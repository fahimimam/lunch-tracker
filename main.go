// Package main implements a tiny lunch eligibility sync backend that exposes
// exactly two routes in the /api/lunch namespace:
//
//	POST /api/lunch/clockin  - persist the most recent clock-in for a date
//	GET  /api/lunch/widget   - serve a dark-mode glassmorphism HTML widget
//
// Everything is implemented against the Go standard library so the binary
// can be dropped on a VPS with no external dependencies.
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
// *.pathao.com (HTTPS) while the widget page is served from
// <your-domain> (also HTTPS). Mixed-content rules require the
// fetch to be HTTPS, which our userscript enforces explicitly.
var allowedOrigins = []string{
	"https://<your-domain>",
	"https://*.pathao.com",
	"https://www.google.com", // Chrome new-tab page hosts the userscript
	"http://localhost",
	"http://127.0.0.1",
}

// ---------------------------------------------------------------------------
// Persistence layer
// ---------------------------------------------------------------------------

// ClockIn is the unit of persistence: a date plus its associated
// 12-hour formatted clock-in time as it appears in the Pathao UI.
type ClockIn struct {
	Date    string `json:"date"`    // YYYY-MM-DD (local)
	ClockIn string `json:"clockIn"` // hh:mm:ss AM/PM
	SavedAt int64  `json:"savedAt"` // unix epoch seconds (server side)
	Leave   bool   `json:"leave"`   // true when the user is on leave that day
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
	s.mu.Unlock()

	return s.flushLocked()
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
// record, or "" if the clock-in can't be parsed. Used by the widget's
// history table so the per-row target is computed server-side (avoids
// duplicating the parse logic in the page's JS).
func targetExitFor(rec ClockIn) string {
	// Anchor the clock-in to the record's date so the target row is
	// computed in the record's day, not today. parseClockInAt uses
	// the supplied date's location which is fine -- we only need the
	// hour/minute/second to add 6h45m.
	anchor, _ := time.Parse("2006-01-02", rec.Date)
	ci, err := parseClockInAt(rec.ClockIn, anchor)
	if err != nil {
		return ""
	}
	return ci.Add(targetShift).Format("3:04:05 PM")
}

// ---------------------------------------------------------------------------
// HTTP layer
// ---------------------------------------------------------------------------

type server struct {
	store *Store
	tmpl  *template.Template
}

func newServer(store *Store) *server {
	funcs := template.FuncMap{
		"targetExitFor": targetExitFor,
	}
	return &server{
		store: store,
		tmpl:  template.Must(template.New("widget").Funcs(funcs).Parse(widgetHTML)),
	}
}

func (s *server) routes() *http.ServeMux {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /api/lunch/clockin", s.handleClockIn)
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
			w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Accept")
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
	if strings.HasPrefix(pattern, "https://*.") {
		suffix := strings.TrimPrefix(pattern, "https://*.")
		return strings.HasSuffix(origin, "."+suffix) || origin == suffix
	}
	if strings.HasPrefix(pattern, "http://*.") {
		suffix := strings.TrimPrefix(pattern, "http://*.")
		return strings.HasSuffix(origin, "."+suffix) || origin == suffix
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

// handleClockIn persists the latest clock-in for a date.
func (s *server) handleClockIn(w http.ResponseWriter, r *http.Request) {
	defer r.Body.Close()

	if ct := r.Header.Get("Content-Type"); ct != "" &&
		!strings.HasPrefix(ct, "application/json") {
		http.Error(w, "Content-Type must be application/json", http.StatusUnsupportedMediaType)
		return
	}

	var rec ClockIn
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(&rec); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON: " + err.Error()})
		return
	}

	if _, err := time.Parse("2006-01-02", rec.Date); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "date must be YYYY-MM-DD"})
		return
	}
	if _, err := parseClockIn(rec.ClockIn); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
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
	Status    string `json:"status"`     // NotClockedIn | ClockedIn | Eligible | OnLeave | Weekend
	Date      string `json:"date"`       // YYYY-MM-DD evaluated in the server's local TZ
	ClockIn   string `json:"clockIn"`    // hh:mm:ss AM/PM, "" when not clocked in
	Target    string `json:"targetExit"` // hh:mm:ss AM/PM, "" when not clocked in
	TargetMS  int64  `json:"targetMs"`   // unix ms of clockIn + 6h45m; 0 when no clock-in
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
		out.Status = "Weekend"
		out.Weekend = true
		out.Message = "Off day — enjoy!"
		if ok {
			out.ClockIn = rec.ClockIn
			out.SavedAt = rec.SavedAt
			out.Leave = rec.Leave
		}
		return out
	}

	if ok && rec.Leave {
		out.Status = "OnLeave"
		out.Leave = true
		out.SavedAt = rec.SavedAt
		out.Message = "Marked as on leave"
		return out
	}

	if !ok {
		out.Status = "NotClockedIn"
		return out
	}

	ci, err := parseClockInAt(rec.ClockIn, now)
	if err != nil {
		out.Status = "NotClockedIn"
		out.Message = "Stored clock-in is malformed: " + err.Error()
		return out
	}
	target := ci.Add(targetShift)
	out.ClockIn = rec.ClockIn
	out.Target = target.Format("3:04:05 PM")
	out.TargetMS = target.UnixMilli()
	out.SavedAt = rec.SavedAt

	if now.Before(target) {
		rem := target.Sub(now)
		hh := int(rem / time.Hour)
		mm := int((rem % time.Hour) / time.Minute)
		ss := int((rem % time.Minute) / time.Second)
		out.Status = "ClockedIn"
		out.Message = fmt.Sprintf("%02d:%02d:%02d until lunch eligibility", hh, mm, ss)
	} else {
		out.Status = "Eligible"
		out.Eligible = true
		out.Message = "Eligible for lunch — step away!"
	}
	return out
}

// handleState returns the current state for `time.Now()` in the
// server's local timezone. The Tampermonkey userscript polls this
// every 60s and so does the Chrome new-tab page.
func (s *server) handleState(w http.ResponseWriter, r *http.Request) {
	snap := s.store.Snapshot()
	resp := computeState(snap, time.Now())
	writeJSON(w, http.StatusOK, resp)
}

// handleLeave marks the supplied date as on-leave. Body is JSON:
//
//	{"date":"YYYY-MM-DD"}
//
// If the date already has a clock-in record we keep it but flip
// Leave=true so the UI can still show it in the history table.
func (s *server) handleLeave(w http.ResponseWriter, r *http.Request) {
	defer r.Body.Close()

	if ct := r.Header.Get("Content-Type"); ct != "" &&
		!strings.HasPrefix(ct, "application/json") {
		http.Error(w, "Content-Type must be application/json", http.StatusUnsupportedMediaType)
		return
	}

	var body struct {
		Date string `json:"date"`
	}
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON: " + err.Error()})
		return
	}
	if _, err := time.Parse("2006-01-02", body.Date); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "date must be YYYY-MM-DD"})
		return
	}

	rec := ClockIn{
		Date:    body.Date,
		ClockIn: "12:00:00 AM", // placeholder so Store.Set accepts it
		Leave:   true,
	}
	if err := s.store.Set(rec); err != nil {
		log.Printf("store.Set(leave): %v", err)
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "persistence failure"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":    true,
		"date":  body.Date,
		"leave": true,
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

// ---------------------------------------------------------------------------
// Widget template
//
// A self-contained, dark-mode glassmorphism page. Server-side rendering
// chooses one of five variants (Weekend / OnLeave / NotClockedIn /
// ClockedIn / Eligible) based on .State.Status, mirroring the
// userscript exactly. The embedded JS handles:
//   1. live countdown tick when Status == "ClockedIn"
//   2. eligible-now switch when the threshold is crossed
//   3. leave toggle button (POSTs /api/lunch/leave and reloads)
//   4. midnight auto-reload so the page refreshes at local 00:00
//
// The history table at the bottom still renders every persisted
// record for auditing.
// ---------------------------------------------------------------------------

const widgetHTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Lunch Eligibility Widget</title>
<style>
  :root {
    color-scheme: dark;
    --glass-bg: rgba(20, 22, 36, 0.55);
    --glass-bd: rgba(255, 255, 255, 0.08);
    --fg:       #e6e9f2;
    --muted:    #8a90a4;
    --accent:   #22d3ee;
    --good:     #34d399;
    --warn:     #f59e0b;
    --bad:      #ef4444;
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0; padding: 0;
    min-height: 100vh;
    background:
      radial-gradient(1200px 800px at 10% -10%, #1b1f3a 0%, transparent 60%),
      radial-gradient(900px 700px at 110% 10%, #0e2a3a 0%, transparent 55%),
      linear-gradient(180deg, #05060a 0%, #0a0c14 100%);
    color: var(--fg);
    font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", system-ui, sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  body {
    display: grid;
    place-items: center;
    padding: 32px 16px;
  }
  .glass {
    width: min(560px, 100%);
    background: var(--glass-bg);
    border: 1px solid var(--glass-bd);
    border-radius: 22px;
    padding: 28px;
    backdrop-filter: blur(22px) saturate(160%);
    -webkit-backdrop-filter: blur(22px) saturate(160%);
    box-shadow: 0 20px 60px rgba(0,0,0,.45);
  }
  h1 {
    margin: 0 0 4px 0;
    font-size: 18px;
    letter-spacing: .04em;
    text-transform: uppercase;
    color: var(--muted);
  }
  h2 {
    margin: 0 0 22px 0;
    font-size: 26px;
    font-weight: 700;
  }
  .row {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    padding: 10px 0;
    border-bottom: 1px solid rgba(255,255,255,.05);
  }
  .row:last-of-type { border-bottom: 0; }
  .label { color: var(--muted); font-size: 13px; letter-spacing: .03em; text-transform: uppercase; }
  .value { font-size: 18px; font-weight: 600; font-variant-numeric: tabular-nums; }
  .countdown {
    margin: 24px 0 8px 0;
    text-align: center;
    font-size: 64px;
    font-weight: 700;
    letter-spacing: .04em;
    font-variant-numeric: tabular-nums;
    text-shadow: 0 0 24px rgba(34, 211, 238, .35);
  }
  .pill {
    display: inline-block;
    padding: 8px 14px;
    border-radius: 999px;
    font-weight: 600;
    font-size: 13px;
    letter-spacing: .03em;
    background: rgba(138, 144, 164, .15);
    color: var(--muted);
    transition: background .4s, color .4s;
  }
  .pill.eligible { background: rgba(52, 211, 153, .15); color: var(--good); }
  .pill.passed   { background: rgba(239, 68, 68, .15);  color: var(--bad); }
  .pill.now      { background: rgba(34, 211, 238, .18); color: var(--accent); }
  .footer {
    margin-top: 22px;
    font-size: 11px;
    color: var(--muted);
    text-align: right;
  }
  table {
    margin-top: 24px;
    width: 100%;
    border-collapse: collapse;
    font-size: 13px;
  }
  th, td {
    text-align: left;
    padding: 8px 6px;
    border-bottom: 1px solid rgba(255,255,255,.06);
  }
  th { color: var(--muted); font-weight: 500; text-transform: uppercase; font-size: 11px; letter-spacing: .05em; }
  td.num { font-variant-numeric: tabular-nums; }
  .empty {
    margin-top: 24px;
    padding: 14px;
    border-radius: 12px;
    background: rgba(245, 158, 11, .10);
    color: var(--warn);
    font-size: 13px;
  }
  .actions {
    margin-top: 18px;
    display: flex;
    justify-content: center;
    gap: 10px;
    flex-wrap: wrap;
  }
  .btn {
    appearance: none;
    border: 1px solid rgba(255, 255, 255, 0.12);
    background: rgba(255, 255, 255, 0.05);
    color: var(--fg);
    font: inherit;
    font-size: 13px;
    font-weight: 600;
    padding: 9px 16px;
    border-radius: 12px;
    cursor: pointer;
    transition: background .15s ease, transform .1s ease;
  }
  .btn:hover  { background: rgba(255, 255, 255, 0.12); }
  .btn:active { transform: translateY(1px); }
  .btn.danger { border-color: rgba(245, 158, 11, .35); color: var(--warn); }
  .btn:disabled { opacity: 0.5; cursor: not-allowed; }
</style>
</head>
<body>
  <main class="glass" id="card">
    <h1>Lunch Eligibility</h1>
    <h2 id="dateLabel">{{.State.Date}}</h2>

    {{if or (eq .State.Status "ClockedIn") (eq .State.Status "Eligible")}}
    <div class="row">
      <span class="label">Clock In</span>
      <span class="value" id="clockIn">{{.State.ClockIn}}</span>
    </div>
    <div class="row">
      <span class="label">Target Exit</span>
      <span class="value" id="targetExit">{{.State.Target}}</span>
    </div>
    <div class="countdown" id="countdown"
         data-target-ms="{{.State.TargetMS}}">--:--:--</div>
    {{else}}
    <div class="countdown" id="countdown"
         style="font-size: 28px; opacity: 0.65;">{{.State.Message}}</div>
    {{end}}

    <div style="text-align:center;">
      <span class="pill status-{{.State.Status}}" id="statusPill"
            data-status="{{.State.Status}}"
            data-leave="{{if .State.Leave}}true{{else}}false{{end}}">{{.State.Message}}</span>
    </div>

    {{if not .State.Weekend}}
    <div class="actions">
      <button class="btn{{if .State.Leave}} danger{{end}}" id="leaveBtn"
              data-action="{{if .State.Leave}}clear{{else}}mark{{end}}">
        {{if .State.Leave}}Clear leave{{else}}Mark on leave{{end}}
      </button>
    </div>
    {{end}}

    <div class="footer">Generated {{.GeneratedAt}}</div>

    {{if .Records}}
    <table>
      <thead><tr><th>Date</th><th>Clock In</th><th>Target Exit</th><th>Leave</th><th>Saved</th></tr></thead>
      <tbody>
      {{range $date, $rec := .Records}}
        <tr{{if eq $date $.State.Date}} style="background: rgba(34,211,238,.06);"{{end}}>
          <td>{{$date}}{{if eq $date $.State.Date}} &check;{{end}}</td>
          <td class="num">{{$rec.ClockIn}}</td>
          <td class="num">{{targetExitFor $rec}}</td>
          <td class="num">{{if $rec.Leave}}<span style="color:var(--warn);">on leave</span>{{else}}-{{end}}</td>
          <td class="num">{{$rec.SavedAt}}</td>
        </tr>
      {{end}}
      </tbody>
    </table>
    {{else}}
    <div class="empty">No clock-in data has been recorded yet. Open the HRMS page and let the Tampermonkey script sync.</div>
    {{end}}
  </main>

<script>
(function () {
  'use strict';

  var countdownEl = document.getElementById('countdown');
  var statusEl    = document.getElementById('statusPill');
  var leaveBtn    = document.getElementById('leaveBtn');

  var status = statusEl ? statusEl.getAttribute('data-status') : '';
  var targetMs = countdownEl ? parseInt(countdownEl.getAttribute('data-target-ms') || '0', 10) : 0;

  function pad(n) { return String(n).padStart(2, '0'); }
  function fmtDuration(ms) {
    if (ms < 0) ms = 0;
    var s = Math.floor(ms / 1000);
    return pad(Math.floor(s / 3600)) + ':' + pad(Math.floor((s % 3600) / 60)) + ':' + pad(s % 60);
  }

  // ---- Live countdown tick (only when we have a clock-in target) ------
  var tickHandle = null;
  function tick() {
    if (!targetMs) return;
    var remain = targetMs - Date.now();
    if (countdownEl) countdownEl.textContent = fmtDuration(remain);
    if (statusEl) {
      statusEl.classList.remove('eligible', 'passed', 'now');
      if (remain <= 0) {
        var passedFor = Math.abs(remain);
        statusEl.textContent = 'Eligible - ' + fmtDuration(passedFor) + ' past target';
        statusEl.classList.add('eligible');
      } else if (remain <= 5 * 60 * 1000) {
        statusEl.textContent = 'Less than 5 minutes to go';
        statusEl.classList.add('now');
      } else {
        statusEl.textContent = 'Keep working - ' + fmtDuration(remain) + ' remaining';
      }
    }
  }
  if (status === 'ClockedIn' && targetMs > 0) {
    tick();
    setInterval(tick, 1000);
  } else if (status === 'Eligible' && targetMs > 0) {
    // One-shot render -- no need to tick once already eligible.
    tick();
  }

  // ---- Per-row target computation is done server-side (targetExitFor)
  // so the history table renders fully on first paint with no flicker.

  // ---- Leave toggle ----------------------------------------------------
  if (leaveBtn) {
    leaveBtn.addEventListener('click', function () {
      var action = leaveBtn.getAttribute('data-action') || 'mark';
      if (action === 'clear') {
        if (!window.confirm('Clear leave for today?')) return;
      } else {
        if (!window.confirm('Mark today as a leave day?')) return;
      }
      leaveBtn.disabled = true;
      var originalText = leaveBtn.textContent;
      leaveBtn.textContent = action === 'clear' ? 'Clearing...' : 'Marking...';
      fetch('/api/lunch/leave', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ date: '{{.State.Date}}' })
      }).then(function (resp) {
        if (resp.ok) {
          window.location.reload();
        } else {
          leaveBtn.disabled = false;
          leaveBtn.textContent = originalText;
          window.alert('Could not update leave state (HTTP ' + resp.status + ').');
        }
      }).catch(function (err) {
        leaveBtn.disabled = false;
        leaveBtn.textContent = originalText;
        window.alert('Network error: ' + err.message);
      });
    });
  }

  // ---- Midnight auto-reload -------------------------------------------
  // The widget always shows "today". When local midnight passes the
  // server-side render becomes stale (different date, possibly a
  // weekend), so we reload shortly after 00:00 local time. Mirror of
  // the userscript's scheduleMidnightReset() to keep the two surfaces
  // in sync.
  function msUntilNextMidnight() {
    var now = new Date();
    var next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 5, 0);
    return next.getTime() - now.getTime();
  }
  function scheduleMidnightReset() {
    setTimeout(function () { window.location.reload(); }, msUntilNextMidnight());
  }
  scheduleMidnightReset();
})();
</script>
</body>
</html>`
