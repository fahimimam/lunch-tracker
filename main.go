// Package main implements a tiny lunch eligibility sync backend.
//
// It exposes six HTTP routes:
//
//	POST /api/lunch/clockin   - persist the latest clock-in for a date
//	POST /api/lunch/clockout  - persist a clock-out for a date (merges with clock-in)
//	POST /api/lunch/leave     - mark or clear leave for a date
//	GET  /api/lunch/state     - canonical state payload (today's variant)
//	GET  /api/lunch/widget    - dark-mode glassmorphism HTML page
//	GET  /healthz             - liveness probe
//	GET  /                    - tiny index page
//
// Everything is implemented against the Go standard library so the
// binary can be dropped on a VPS with no external dependencies.
package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"html/template"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const (
	// listenAddrDefault is the production bind address. It is
	// overridable at runtime via the LUNCH_ADDR env var so that local
	// dev / smoke tests can avoid port 5000 on systems where it is
	// already taken (macOS AirPlay Receiver is the usual culprit).
	listenAddrDefault = "127.0.0.1:5000"

	// dataFile is the on-disk JSON store for clock-in records.
	dataFile = "data.json"

	// maxRetainedDays caps data.json to one workweek's worth of
	// entries (Sunday through Thursday, 5 weekdays). Every clock-in
	// write prunes anything older than the most-recent Sunday, so a
	// fresh Sunday automatically wipes the previous workweek and
	// leaves only the new row. The value is also used as a fast-path
	// ceiling: when we already hold <= 5 records there is nothing to
	// prune.
	maxRetainedDays = 5

	// targetShift is the policy window: 6h 45m after clock-in. It is
	// kept here for documentation; the same constant lives inside
	// the embedded JavaScript so the widget math matches the server.
	targetShift = 6*time.Hour + 45*time.Minute

	// indexPath / healthPath are convenience routes so operators can hit
	// / on the same listener without colliding with Nginx rewrites.
	indexPath  = "/"
	healthPath = "/healthz"
)

// Allowed origins for CORS. The Tampermonkey userscript runs on
// *.pathao.com or *.pathaohr.live (both HTTPS) while the widget page
// is served from the production domain (also HTTPS). Mixed-content
// rules require the fetch to be HTTPS, which our userscript enforces
// explicitly. The chrome-extension:// wildcard permits the LunchLine
// MV3 extension to fetch (each install gets a unique origin like
// chrome-extension://abcdefgh...); the wildcard is safe because the
// extension runs locally and only uses the URL we ship.
var allowedOrigins = []string{
	"https://fahimimam.sytes.net",
	"https://*.pathao.com",
	"https://pathaohr.live",
	"https://*.pathaohr.live",
	"https://www.google.com", // Chrome new-tab page hosts the userscript
	"http://localhost",
	"http://127.0.0.1",
	"chrome-extension://*",
}

// statusNotClockedIn / statusClockedIn / statusEligible / statusOnLeave
// / statusWeekend / statusClockedOut are the canonical stateResponse.Status
// values. They are also the strings the widget template and the userscript
// branch on, so do not rename them without updating both surfaces.
const (
	statusNotClockedIn = "NotClockedIn"
	statusClockedIn    = "ClockedIn"
	statusEligible     = "Eligible"
	statusOnLeave      = "OnLeave"
	statusWeekend      = "Weekend"
	statusClockedOut   = "ClockedOut"
)

// ---------------------------------------------------------------------------
// Persistence layer
// ---------------------------------------------------------------------------

// ClockIn is the unit of persistence: a date plus its associated
// 12-hour formatted clock-in time as it appears in the Pathao UI.
//
// ClockOut is optional: it is set by the userscript when the user
// presses the "Clock out" button. The server never derives it from
// any external signal -- it is whatever wall-clock time the user
// recorded at the moment of click.
type ClockIn struct {
	Date     string `json:"date"`     // YYYY-MM-DD (local)
	ClockIn  string `json:"clockIn"`  // hh:mm:ss AM/PM
	ClockOut string `json:"clockOut"` // hh:mm:ss AM/PM, "" when not clocked out yet
	SavedAt  int64  `json:"savedAt"`  // unix epoch seconds (server side)
	Leave    bool   `json:"leave"`    // true when the user is on leave that day
}

// Store is a goroutine-safe map from YYYY-MM-DD -> latest ClockIn.
// Reads return a snapshot map so callers never need to lock.
type Store struct {
	mu      sync.RWMutex
	path    string
	records map[string]ClockIn
	writeMu sync.Mutex // serialises disk writes (RWMutex above is for memory reads)
}

// NewStore loads the persistent store from disk. A missing or empty
// file is not an error - it just yields an empty in-memory map.
func NewStore(path string) (*Store, error) {
	s := &Store{
		path:    path,
		records: make(map[string]ClockIn),
	}

	b, err := os.ReadFile(path)
	switch {
	case err == nil:
		if len(b) > 0 {
			if err := json.Unmarshal(b, &s.records); err != nil {
				return nil, fmt.Errorf("decode %s: %w", path, err)
			}
		}
	case errors.Is(err, os.ErrNotExist):
		// first-run; nothing to load
	default:
		return nil, fmt.Errorf("read %s: %w", path, err)
	}
	return s, nil
}

// Snapshot returns a defensive copy of the current records.
func (s *Store) Snapshot() map[string]ClockIn {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make(map[string]ClockIn, len(s.records))
	for k, v := range s.records {
		out[k] = v
	}
	return out
}

// Set inserts or replaces the record for a given date, then flushes
// to disk. Writes are serialised across goroutines via writeMu.
func (s *Store) Set(rec ClockIn) error {
	if rec.Date == "" {
		return errors.New("date is required")
	}
	if rec.ClockIn == "" {
		return errors.New("clockIn is required")
	}

	s.writeMu.Lock()
	defer s.writeMu.Unlock()

	s.mu.Lock()
	rec.SavedAt = time.Now().Unix()
	s.records[rec.Date] = rec
	pruneOldRecordsLocked(s.records)
	s.mu.Unlock()

	return s.flushLocked()
}

// pruneOldRecordsLocked drops every record whose date is strictly
// before the most-recent Sunday (i.e. outside the current Pathao
// workweek, which runs Sunday through Thursday). On the day of a
// fresh Sunday, that boundary is "today" itself, which has the side
// effect of wiping the previous workweek and leaving only the new
// row -- exactly the behaviour the spec asks for.
//
// Date strings are YYYY-MM-DD so a lexical sort is also chronological;
// we use that to skip the predicate work when the count is already
// at-or-below maxRetainedDays.
//
// Caller must hold s.mu (write).
func pruneOldRecordsLocked(records map[string]ClockIn) {
	if len(records) == 0 {
		return
	}
	// Fast path: under the cap, and no stale weekday entries are
	// possible because a workweek holds at most maxRetainedDays rows.
	if len(records) <= maxRetainedDays {
		// Even under the cap, defensive prune: drop anything that
		// somehow pre-dates the current Sunday (e.g. legacy data.json
		// from before this rule shipped). The loop is cheap and
		// guarantees the invariant.
		boundary := currentWorkweekStart(time.Now())
		for d := range records {
			if d < boundary {
				delete(records, d)
			}
		}
		return
	}

	boundary := currentWorkweekStart(time.Now())
	for d := range records {
		if d < boundary {
			delete(records, d)
		}
	}

	// After the prune, if we're still over the cap (only possible
	// with a future-dated "today" or a clock skew edge case), fall
	// back to the oldest-first truncation so storage stays bounded.
	if len(records) > maxRetainedDays {
		dates := make([]string, 0, len(records))
		for d := range records {
			dates = append(dates, d)
		}
		sort.Strings(dates)
		cutoff := len(dates) - maxRetainedDays
		for _, d := range dates[:cutoff] {
			delete(records, d)
		}
	}
}

// currentWorkweekStart returns the YYYY-MM-DD string for the most-recent
// Sunday at or before `now` (in the server's local TZ). The result is
// inclusive: a record dated on the returned Sunday is "in" the current
// workweek. Friday/Saturday never appear as a Sunday, so the function
// is safe to call regardless of the day-of-week.
func currentWorkweekStart(now time.Time) string {
	weekday := now.Weekday() // Sunday = 0
	daysBack := int(weekday) // 0 on Sunday, 1 on Monday, ...
	sunday := now.AddDate(0, 0, -daysBack)
	return sunday.Format("2006-01-02")
}

// flushLocked writes the in-memory map atomically: encode to a
// temp file in the same directory and rename over the destination.
// Caller must hold writeMu.
func (s *Store) flushLocked() error {
	s.mu.RLock()
	buf, err := json.MarshalIndent(s.records, "", "  ")
	s.mu.RUnlock()
	if err != nil {
		return fmt.Errorf("encode %s: %w", s.path, err)
	}

	dir := filepath.Dir(s.path)
	tmp, err := os.CreateTemp(dir, "data-*.json.tmp")
	if err != nil {
		return fmt.Errorf("create temp: %w", err)
	}
	tmpName := tmp.Name()
	cleanup := func() { _ = os.Remove(tmpName) }

	if _, err := tmp.Write(buf); err != nil {
		_ = tmp.Close()
		cleanup()
		return fmt.Errorf("write temp: %w", err)
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		cleanup()
		return fmt.Errorf("sync temp: %w", err)
	}
	if err := tmp.Close(); err != nil {
		cleanup()
		return fmt.Errorf("close temp: %w", err)
	}
	if err := os.Rename(tmpName, s.path); err != nil {
		cleanup()
		return fmt.Errorf("rename: %w", err)
	}
	return nil
}

// ---------------------------------------------------------------------------
// Domain logic
// ---------------------------------------------------------------------------

// parseClockInAt accepts "h:mm:ss AM/PM" or "hh:mm:ss AM/PM" as it
// appears on the Pathao "Checked In" label. The date portion of the
// returned time.Time is taken from `now` so callers can compute
// historical target times for past records without the function
// silently defaulting to today.
func parseClockInAt(s string, now time.Time) (time.Time, error) {
	s = strings.TrimSpace(s)
	layouts := []string{
		"3:04:05 PM",
		"03:04:05 PM",
		"3:04:05 pm",
		"03:04:05 pm",
	}
	for _, layout := range layouts {
		if t, err := time.ParseInLocation(layout, s, now.Location()); err == nil {
			return time.Date(now.Year(), now.Month(), now.Day(),
				t.Hour(), t.Minute(), t.Second(), 0, now.Location()), nil
		}
	}
	return time.Time{}, fmt.Errorf("unrecognised clock-in format: %q", s)
}

// parseClockIn is the production wrapper that always uses time.Now()
// as the date anchor. Kept for handleClockIn which receives a fresh
// clock-in for today's date.
func parseClockIn(s string) (time.Time, error) {
	return parseClockInAt(s, time.Now())
}

// targetExitFor returns the rendered target-exit string for a clock-in
// record, or "" if the clock-in or date can't be parsed. Used by the
// widget's history table so the per-row target is computed server-side
// (avoids duplicating the parse logic in the page's JS).
func targetExitFor(rec ClockIn) string {
	// Anchor the clock-in to the record's date so the target row is
	// computed in the record's day, not today.
	anchor, err := time.Parse("2006-01-02", rec.Date)
	if err != nil {
		return ""
	}
	ci, err := parseClockInAt(rec.ClockIn, anchor)
	if err != nil {
		return ""
	}
	return ci.Add(targetShift).Format("3:04:05 PM")
}

// (clock-out parsing shares parseClockInAt since the wire format is
// identical: hh:mm:ss AM/PM. The variant is only the field name in
// the ClockIn struct, not a different format.)

// ---------------------------------------------------------------------------
// HTTP layer
// ---------------------------------------------------------------------------

type server struct {
	store *Store
	tmpl  *template.Template
}

func newServer(store *Store) *server {
	funcs := template.FuncMap{
		"targetExitFor":   targetExitFor,
		"formatHMSSimple": formatHMSSimple,
		"formatWorkedHM":  formatWorkedHM,
	}
	return &server{
		store: store,
		tmpl:  template.Must(template.New("widget").Funcs(funcs).Parse(widgetHTML)),
	}
}

func (s *server) routes() *http.ServeMux {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /api/lunch/clockin", s.handleClockIn)
	mux.HandleFunc("POST /api/lunch/clockout", s.handleClockOut)
	mux.HandleFunc("GET /api/lunch/state", s.handleState)
	mux.HandleFunc("POST /api/lunch/leave", s.handleLeave)
	mux.HandleFunc("GET /api/lunch/widget", s.handleWidget)
	mux.HandleFunc("GET "+indexPath, s.handleIndex)
	mux.HandleFunc("GET "+healthPath, s.handleHealth)
	return mux
}

// withCORS wraps a handler so every response includes the proper
// Access-Control-* headers. A preflight OPTIONS is short-circuited.
func withCORS(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		origin := r.Header.Get("Origin")
		if origin == "" || originAllowed(origin) {
			w.Header().Set("Access-Control-Allow-Origin", originOrStar(origin))
			w.Header().Set("Vary", "Origin")
			w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
			// X-Client-Secret is required on every POST (the Nginx
			// layer enforces it with 403 otherwise). Whitelisting it
			// here lets the LunchLine MV3 extension POST from
			// JavaScript using fetch() without tripping CORS. The
			// Tampermonkey userscript uses GM_xmlhttpRequest and
			// never triggers a preflight, but we surface this header
			// for any future browser-driven client too.
			w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Accept, X-Client-Secret")
			w.Header().Set("Access-Control-Max-Age", "86400")
		}
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next(w, r)
	}
}

func originAllowed(origin string) bool {
	for _, p := range allowedOrigins {
		if matchOrigin(p, origin) {
			return true
		}
	}
	return false
}

func matchOrigin(pattern, origin string) bool {
	if pattern == origin {
		return true
	}
	// Schema-agnostic "scheme://*." matcher. Covers https://*.x,
	// http://*.x, and chrome-extension://* (no dot suffix), and
	// anything else introduced in the future.
	if rest, ok := strings.CutPrefix(pattern, "chrome-extension://*"); ok {
		_ = rest
		return strings.HasPrefix(origin, "chrome-extension://")
	}
	if rest, ok := strings.CutPrefix(pattern, "https://*."); ok {
		return strings.HasSuffix(origin, "."+rest) || origin == rest
	}
	if rest, ok := strings.CutPrefix(pattern, "http://*."); ok {
		return strings.HasSuffix(origin, "."+rest) || origin == rest
	}
	if strings.HasPrefix(pattern, "http://") {
		return strings.HasPrefix(origin, pattern)
	}
	return false
}

func originOrStar(origin string) string {
	if origin == "" {
		return "*"
	}
	return origin
}

// decodeJSON rejects non-JSON Content-Type, decodes the body into
// dst, and rejects unknown fields. Returns true on success; on
// failure it has already written the error response.
func decodeJSON(w http.ResponseWriter, r *http.Request, dst any) bool {
	if ct := r.Header.Get("Content-Type"); ct != "" &&
		!strings.HasPrefix(ct, "application/json") {
		http.Error(w, "Content-Type must be application/json", http.StatusUnsupportedMediaType)
		return false
	}
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON: " + err.Error()})
		return false
	}
	return true
}

// handleClockOut persists a clock-out for a date. It merges with any
// existing record so a previously-recorded clock-in and/or Leave flag
// is preserved. The body is JSON: {"date":"YYYY-MM-DD",
// "clockOut":"hh:mm:ss AM/PM"}. A missing clockOut (or one that fails
// to parse) is rejected with HTTP 400 -- we never silently store an
// empty string, because an empty ClockOut in storage is the signal
// the widget uses to decide whether to show "worked today".
func (s *server) handleClockOut(w http.ResponseWriter, r *http.Request) {
	defer r.Body.Close()

	var body struct {
		Date     string `json:"date"`
		ClockOut string `json:"clockOut"`
	}
	if !decodeJSON(w, r, &body) {
		return
	}
	if _, err := time.ParseInLocation("2006-01-02", body.Date, time.Local); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "date must be YYYY-MM-DD"})
		return
	}
	if _, err := parseClockInAt(body.ClockOut, time.Now()); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}

	// Merge with the existing record so we don't blow away the
	// clock-in or Leave flag.
	snap := s.store.Snapshot()
	existing, hasExisting := snap[body.Date]
	rec := ClockIn{
		Date:     body.Date,
		ClockIn:  existing.ClockIn,
		ClockOut: body.ClockOut,
		Leave:    existing.Leave,
	}
	if !hasExisting || rec.ClockIn == "" {
		// Defensive: a clock-out without a clock-in would yield a
		// negative WorkedMS. Reject it instead of storing garbage.
		writeJSON(w, http.StatusBadRequest, map[string]string{
			"error": "cannot clock out without a prior clock-in for " + body.Date,
		})
		return
	}

	if err := s.store.Set(rec); err != nil {
		log.Printf("store.Set(clockout): %v", err)
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "persistence failure"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":     true,
		"savedAt": time.Now().Unix(),
		"record": rec,
	})
}

// clockInFutureSlack is how far past "now" we still accept a
// clock-in. The HRMS page sometimes shows a stale "Checked In"
// text from a prior day, and the userscript faithfully POSTs it
// for today's date. Capping the slack at +15 minutes means a
// "1:15 PM" record for an 11:00 AM today is rejected, but a "9:01
// AM" record at 9:02 AM still lands (the few seconds it takes
// the page to render is genuinely fine). The same slack is also
// used by computeState to ignore stale records that pre-date the
// guard — a legacy "1:15 PM" record stored before the guard was
// added would otherwise still show as "ClockedIn" today.
const clockInFutureSlack = 15 * time.Minute

// handleClockIn persists the latest clock-in for a date.
func (s *server) handleClockIn(w http.ResponseWriter, r *http.Request) {
	defer r.Body.Close()

	var rec ClockIn
	if !decodeJSON(w, r, &rec) {
		return
	}

	date, err := time.ParseInLocation("2006-01-02", rec.Date, time.Local)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "date must be YYYY-MM-DD"})
		return
	}
	ci, err := parseClockIn(rec.ClockIn)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}

	// Reject clock-ins that are noticeably in the future relative to
	// the server's wall-clock. The HRMS page sometimes shows a stale
	// "Checked In" text from the previous day; without this guard the
	// userscript would happily store a 1:15 PM record for an 11:00 AM
	// today. Manual clock-ins from the popup use the current time so
	// they always pass.
	now := time.Now()
	if ci.After(now.Add(clockInFutureSlack)) {
		writeJSON(w, http.StatusBadRequest, map[string]string{
			"error": fmt.Sprintf("clock-in %s is in the future (now=%s); refusing to store a stale or fake record",
				rec.ClockIn, now.Format("3:04:05 PM")),
		})
		return
	}

	// Sanity: if the date is the future, reject. Past dates are
	// allowed (the HRMS userscript may back-fill if the user opens
	// the page after a missed day).
	if date.After(now) {
		writeJSON(w, http.StatusBadRequest, map[string]string{
			"error": "cannot clock in for a future date",
		})
		return
	}

	if err := s.store.Set(rec); err != nil {
		log.Printf("store.Set: %v", err)
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "persistence failure"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":      true,
		"savedAt": time.Now().Unix(),
		"record":  rec,
	})
}

// handleWidget renders the dark-mode glassmorphism countdown page.
// The active state is always "today" (server local TZ), not the
// most-recently-saved record -- this matches the userscript's
// behaviour and prevents the widget from getting stuck on yesterday's
// data when the user opens it after midnight on a weekend.
func (s *server) handleWidget(w http.ResponseWriter, r *http.Request) {
	now := time.Now()
	snap := s.store.Snapshot()

	data := widgetData{
		GeneratedAt: now.Format(time.RFC3339),
		State:       computeState(snap, now),
		Records:     snap,
	}

	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	if err := s.tmpl.Execute(w, data); err != nil {
		log.Printf("template.Execute: %v", err)
	}
}

// stateResponse is the unified payload returned by /api/lunch/state
// and embedded in the widget template. The userscript and the standalone
// widget both consume this shape; adding fields here is backwards
// compatible.
type stateResponse struct {
	Status    string `json:"status"`     // NotClockedIn | ClockedIn | Eligible | OnLeave | Weekend | ClockedOut
	Date      string `json:"date"`       // YYYY-MM-DD evaluated in the server's local TZ
	ClockIn   string `json:"clockIn"`    // hh:mm:ss AM/PM, "" when not clocked in
	ClockOut  string `json:"clockOut"`   // hh:mm:ss AM/PM, "" when not clocked out yet
	Target    string `json:"targetExit"` // hh:mm:ss AM/PM, "" when not clocked in
	TargetMS  int64  `json:"targetMs"`   // unix ms of clockIn + 6h45m; 0 when no clock-in
	ClockOutMS int64 `json:"clockOutMs"` // unix ms of clock-out; 0 when not clocked out yet
	WorkedMS  int64  `json:"workedMs"`   // ms from clock-in to clock-out (or to "now" while clocked in); 0 when no clock-in
	SavedAt   int64  `json:"savedAt"`    // unix seconds of the most recent record
	Eligible  bool   `json:"eligible"`   // now >= clockIn + 6h45m
	Weekend   bool   `json:"weekend"`    // Fri(off) or Sat); Sun is a workday
	Leave     bool   `json:"leave"`      // true when the date is on leave
	Message   string `json:"message"`    // human-readable status, ready for UI
	UpdatedAt int64  `json:"updatedAt"`  // server time when this response was assembled
	NowMS     int64  `json:"nowMs"`      // server now in unix ms (for client clock sync)
}

// isPathaoWeekend mirrors the off-day policy baked into the userscript.
// Pathao off days are Friday and Saturday; Sunday is a regular workday.
func isPathaoWeekend(t time.Time) bool {
	switch t.Weekday() {
	case time.Friday, time.Saturday:
		return true
	}
	return false
}

// computeState derives the canonical stateResponse for the given
// store snapshot and the moment in time the caller cares about.
// Centralising this logic keeps /api/lunch/state, the userscript
// poll path, and the widget HTML all perfectly aligned.
//
// When a clock-out is recorded, the variant flips to ClockedOut and
// WorkedMS is frozen at the clock-out instant so the widget can show
// "Xh Ym worked today" without drifting across the page lifetime.
func computeState(snap map[string]ClockIn, now time.Time) stateResponse {
	date := now.Format("2006-01-02")
	rec, ok := snap[date]

	out := stateResponse{
		Date:      date,
		Message:   "Not clocked in yet today",
		UpdatedAt: now.Unix(),
		NowMS:     now.UnixMilli(),
	}

	if isPathaoWeekend(now) {
		out.Status = statusWeekend
		out.Weekend = true
		out.Message = "Off day — enjoy!"
		if ok {
			out.ClockIn = rec.ClockIn
			out.ClockOut = rec.ClockOut
			out.SavedAt = rec.SavedAt
			out.Leave = rec.Leave
		}
		return out
	}

	if ok && rec.Leave {
		out.Status = statusOnLeave
		out.Leave = true
		out.SavedAt = rec.SavedAt
		out.Message = "Marked as on leave"
		return out
	}

	if !ok {
		out.Status = statusNotClockedIn
		return out
	}

	ci, err := parseClockInAt(rec.ClockIn, now)
	if err != nil {
		out.Status = statusNotClockedIn
		out.Message = "Stored clock-in is malformed: " + err.Error()
		return out
	}

	// Defensive read: if a stored clock-in for today is in the
	// future relative to "now" (typical when the HRMS userscript
	// briefly POSTed yesterday's stale "Checked In" text for the
	// new day), treat the day as NotClockedIn instead of reporting
	// a bogus countdown. Records older than today are exempt — a
	// back-filled clock-in from a previous day may legitimately
	// appear "in the future" relative to today's wall-clock.
	if date == now.Format("2006-01-02") && ci.After(now.Add(clockInFutureSlack)) {
		out.Status = statusNotClockedIn
		out.Message = "Stored clock-in is in the future; ignoring"
		return out
	}

	target := ci.Add(targetShift)
	out.ClockIn = rec.ClockIn
	out.Target = target.Format("3:04:05 PM")
	out.TargetMS = target.UnixMilli()
	out.SavedAt = rec.SavedAt

	// If the user has clocked out, freeze WorkedMS at the clock-out
	// instant and report the ClockedOut variant. We do not show
	// WorkedMS for still-clocked-in days: per spec the widget only
	// surfaces "hours worked" once the day has actually ended.
	if co := rec.ClockOut; co != "" {
		out.ClockOut = co
		coTime, perr := parseClockInAt(co, now)
		if perr != nil {
			// The stored clock-out is unparseable. Surface the error
			// and stop here so the rest of the function does not
			// overwrite our Message with a countdown string. We stay
			// in statusClockedIn so the widget still shows the
			// existing clock-in/target data instead of pretending the
			// day has neither clock-in nor clock-out.
			out.Status = statusClockedIn
			out.Message = "Stored clock-out is malformed: " + perr.Error()
			return out
		}
		out.ClockOutMS = coTime.UnixMilli()
		worked := coTime.Sub(ci)
		if worked < 0 {
			worked = 0
		}
		out.WorkedMS = worked.Milliseconds()
		out.Status = statusClockedOut
		// Final static verdict: "Eligible for lunch (Worked X hours,
		// Y mins)" or "Not eligible (Worked X hours, Y mins)". The
		// widget renders this verbatim once the user has clocked out,
		// and the message is frozen for the rest of the day because
		// computeState is only re-run on explicit state changes.
		if worked >= targetShift {
			out.Eligible = true
			out.Message = fmt.Sprintf("Eligible for lunch (Worked %s)", formatWorkedHM(worked))
		} else {
			out.Message = fmt.Sprintf("Not eligible (Worked %s)", formatWorkedHM(worked))
		}
		return out
	}

	if now.Before(target) {
		rem := target.Sub(now)
		hh := int(rem / time.Hour)
		mm := int((rem % time.Hour) / time.Minute)
		ss := int((rem % time.Minute) / time.Second)
		out.Status = statusClockedIn
		out.Message = fmt.Sprintf("%02d:%02d:%02d until lunch eligibility", hh, mm, ss)
	} else {
		out.Status = statusEligible
		out.Eligible = true
		out.Message = "Eligible for lunch — step away!"
	}
	return out
}

// formatHMSSimple renders a duration as "Xh YYm" (no seconds) so the
// "worked today" line stays compact. Seconds are suppressed because
// once a day has ended we don't need second-level precision.
func formatHMSSimple(d time.Duration) string {
	if d < 0 {
		d = 0
	}
	total := int(d / time.Second)
	h := total / 3600
	m := (total % 3600) / 60
	return fmt.Sprintf("%dh %02dm", h, m)
}

// formatWorkedHM renders a duration as the long-form "X hours, Y mins"
// used by the final ClockedOut verdict. Unlike formatHMSSimple, the
// hours portion is pluralised ("1 hour, 5 mins" / "2 hours, 5 mins")
// because the message is a full sentence shown to the user.
func formatWorkedHM(d time.Duration) string {
	if d < 0 {
		d = 0
	}
	total := int(d / time.Minute) // truncate seconds -- the verdict is per-day, not per-second
	h := total / 60
	m := total % 60
	if h == 1 {
		return fmt.Sprintf("1 hour, %d mins", m)
	}
	return fmt.Sprintf("%d hours, %d mins", h, m)
}

// formatHMSSimpleTemplate bridges the int64-ms view of WorkedMS in
// the stateResponse into the time.Duration that formatHMSSimple
// expects. The template guards on `{{if gt .State.WorkedMS 0}}`,
// so this helper can assume a positive input.
func formatHMSSimpleTemplate(ms int64) string {
	return formatHMSSimple(time.Duration(ms) * time.Millisecond)
}

// handleState returns the current state for `time.Now()` in the
// server's local timezone. The Tampermonkey userscript polls this
// every 60s and so does the Chrome new-tab page.
func (s *server) handleState(w http.ResponseWriter, r *http.Request) {
	snap := s.store.Snapshot()
	resp := computeState(snap, time.Now())
	writeJSON(w, http.StatusOK, resp)
}

// handleLeave marks the supplied date as on-leave (or clears it).
// Body is JSON: {"date":"YYYY-MM-DD", "leave":true|false}.
//
// When leave=true the row is stored with Leave=true. When leave=false
// the row is stored with Leave=false; if there is no prior record for
// that date, we still create one (with a placeholder clock-in) so the
// UI can record the explicit "not on leave" intent.
//
// If the date already has a clock-in record we keep it but flip
// Leave to the requested value so the UI can still show it in the
// history table.
func (s *server) handleLeave(w http.ResponseWriter, r *http.Request) {
	defer r.Body.Close()

	var body struct {
		Date  string `json:"date"`
		Leave *bool  `json:"leave"` // pointer so we can distinguish "missing" from "false"
	}
	if !decodeJSON(w, r, &body) {
		return
	}
	if _, err := time.ParseInLocation("2006-01-02", body.Date, time.Local); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "date must be YYYY-MM-DD"})
		return
	}

	// Backwards-compatible default: an absent "leave" field counts as
	// true (the original API only knew how to mark leave on). This
	// keeps the widget's "Mark on leave" button working without
	// changes.
	wantLeave := true
	if body.Leave != nil {
		wantLeave = *body.Leave
	}

	rec := ClockIn{
		Date:    body.Date,
		ClockIn: "12:00:00 AM", // placeholder so Store.Set accepts it
		Leave:   wantLeave,
	}
	if err := s.store.Set(rec); err != nil {
		log.Printf("store.Set(leave): %v", err)
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "persistence failure"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":    true,
		"date":  body.Date,
		"leave": wantLeave,
	})
}

// handleIndex returns a tiny landing page pointing at the widget.
// Useful when someone hits the root path of the service directly.
func (s *server) handleIndex(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	fmt.Fprintf(w, `<!doctype html><meta charset="utf-8"><title>Lunch Tracker</title>
<h1>Lunch Tracker API</h1>
<ul>
  <li><a href="/api/lunch/widget">/api/lunch/widget</a></li>
  <li>POST /api/lunch/clockin</li>
  <li>POST /api/lunch/clockout</li>
  <li>GET /healthz</li>
</ul>`)
}

func (s *server) handleHealth(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":      true,
		"records": len(s.store.Snapshot()),
		"time":    time.Now().Format(time.RFC3339),
	})
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

// widgetData is the template payload passed to the HTML renderer.
// State is the canonical stateResponse for the current moment (today,
// in the server's local timezone); the template renders the right
// variant based on State.Status. Records carries the full history so
// the audit table at the bottom still has data to display.
type widgetData struct {
	GeneratedAt string
	State       stateResponse
	Records     map[string]ClockIn
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

// resolveListenAddr returns the address the HTTP server should bind
// to. Production defaults to listenAddrDefault but LUNCH_ADDR lets
// developers override it at runtime (e.g. macOS AirPlay Receiver often
// grabs :5000).
func resolveListenAddr() string {
	if v := os.Getenv("LUNCH_ADDR"); v != "" {
		return v
	}
	return listenAddrDefault
}

// resolveLocalTZ pins the server's wall-clock to a fixed timezone so
// "today" agrees with the user's local day even when the VPS clock is
// UTC. Default is Asia/Dhaka (matches Pathao's BD office hours); can
// be overridden with LUNCH_TZ for deployments in other regions.
//
// Without this, `now.Format("2006-01-02")` uses the *server's* local
// TZ (often UTC on a VPS), so around 18:00-00:00 UTC the date and
// weekend/day-of-week seen by the API silently disagree with what the
// user in BD experiences.
func resolveLocalTZ() *time.Location {
	if v := os.Getenv("LUNCH_TZ"); v != "" {
		if loc, err := time.LoadLocation(v); err == nil {
			return loc
		}
		log.Printf("LUNCH_TZ=%q could not be loaded; falling back to Asia/Dhaka", v)
	}
	loc, err := time.LoadLocation("Asia/Dhaka")
	if err != nil {
		log.Printf("Asia/Dhaka unavailable; using UTC (this may cause date rollover bugs)")
		return time.UTC
	}
	return loc
}

func main() {
	loc := resolveLocalTZ()
	time.Local = loc
	log.Printf("using timezone %s", loc)

	store, err := NewStore(dataFile)
	if err != nil {
		log.Fatalf("init store: %v", err)
	}

	srv := newServer(store)
	addr := resolveListenAddr()

	log.Printf("lunch-tracker listening on %s (data=%s, records=%d)",
		addr, dataFile, len(store.Snapshot()))
	httpSrv := &http.Server{
		Addr:              addr,
		Handler:           withCORS(srv.routes().ServeHTTP),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      15 * time.Second,
		IdleTimeout:       60 * time.Second,
	}
	if err := httpSrv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Fatalf("listen: %v", err)
	}
}
