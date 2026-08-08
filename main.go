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

// parseClockIn accepts "h:mm:ss AM/PM" or "hh:mm:ss AM/PM" as it
// appears on the Pathao "Checked In" label.
func parseClockIn(s string) (time.Time, error) {
	s = strings.TrimSpace(s)
	layouts := []string{
		"3:04:05 PM",
		"03:04:05 PM",
		"3:04:05 pm",
		"03:04:05 pm",
	}
	now := time.Now()
	for _, layout := range layouts {
		if t, err := time.ParseInLocation(layout, s, now.Location()); err == nil {
			return time.Date(now.Year(), now.Month(), now.Day(),
				t.Hour(), t.Minute(), t.Second(), 0, now.Location()), nil
		}
	}
	return time.Time{}, fmt.Errorf("unrecognised clock-in format: %q", s)
}

// ---------------------------------------------------------------------------
// HTTP layer
// ---------------------------------------------------------------------------

type server struct {
	store *Store
	tmpl  *template.Template
}

func newServer(store *Store) *server {
	return &server{
		store: store,
		tmpl:  template.Must(template.New("widget").Parse(widgetHTML)),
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
func (s *server) handleWidget(w http.ResponseWriter, r *http.Request) {
	snap := s.store.Snapshot()
	data := widgetData{
		GeneratedAt: time.Now().Format(time.RFC3339),
		Records:     snap,
	}

	// Mark the most recent record as "active" so the front-end can
	// highlight it without re-deriving time logic.
	bestKey, bestRec := "", ClockIn{}
	for k, v := range snap {
		if v.SavedAt > bestRec.SavedAt {
			bestKey, bestRec = k, v
		}
	}
	data.ActiveKey = bestKey
	data.Active = bestRec

	// ActiveDateJS / ActiveClockInJS carry the raw string values
	// (no surrounding JSON quotes). html/template detects the JS
	// expression context and adds the surrounding quotes + escapes
	// any inner special characters for us. Previously these were
	// pre-quoted via json.Marshal which produced the literal text
	// "\"2026-08-06\"" after the template escaped the inner quotes.
	data.ActiveDateJS = bestRec.Date
	data.ActiveClockInJS = bestRec.ClockIn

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
	SavedAt   int64  `json:"savedAt"`    // unix seconds of the most recent record
	Eligible  bool   `json:"eligible"`   // now >= clockIn + 6h45m
	Weekend   bool   `json:"weekend"`    // Fri(off) or Sat/Sun
	Leave     bool   `json:"leave"`      // true when the date is on leave
	Message   string `json:"message"`    // human-readable status, ready for UI
	UpdatedAt int64  `json:"updatedAt"`  // server time when this response was assembled
	NowMS     int64  `json:"nowMs"`      // server now in unix ms (for client clock sync)
}

// isPathaoWeekend mirrors the off-day policy baked into the userscript.
// Friday is a Pathao off day and is treated as a weekend so the UI
// can short-circuit to "Weekend".
func isPathaoWeekend(t time.Time) bool {
	switch t.Weekday() {
	case time.Friday, time.Saturday, time.Sunday:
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

	ci, err := parseClockIn(rec.ClockIn)
	if err != nil {
		out.Status = "NotClockedIn"
		out.Message = "Stored clock-in is malformed: " + err.Error()
		return out
	}
	target := ci.Add(targetShift)
	out.ClockIn = rec.ClockIn
	out.Target = target.Format("3:04:05 PM")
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
// ActiveDateJS / ActiveClockInJS carry raw strings; the template
// applies JS-context escaping and adds the surrounding quotes.
type widgetData struct {
	GeneratedAt     string
	Records         map[string]ClockIn
	ActiveKey       string
	Active          ClockIn
	ActiveDateJS    string
	ActiveClockInJS string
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

func main() {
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
// A self-contained, dark-mode glassmorphism page. The HTML embeds a
// small JS runtime that:
//   1. parses the .Active.ClockIn string + adds 6h45m to get the
//      target exit time
//   2. ticks a HH:MM:SS countdown every second
//   3. switches the status pill to "Eligible for Lunch" once the
//      threshold has passed
//
// The initial snapshot of every persisted record is also rendered as
// a table at the bottom so the operator can audit history at a glance.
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
</style>
</head>
<body>
  <main class="glass" id="card">
    <h1>Lunch Eligibility</h1>
    <h2 id="dateLabel">Loading...</h2>

    <div class="row">
      <span class="label">Clock In</span>
      <span class="value" id="clockIn">--:--:-- --</span>
    </div>
    <div class="row">
      <span class="label">Target Exit</span>
      <span class="value" id="targetExit">--:--:-- --</span>
    </div>

    <div class="countdown" id="countdown">--:--:--</div>

    <div style="text-align:center;">
      <span class="pill" id="statusPill">Waiting for clock-in...</span>
    </div>

    <div class="footer">Generated {{.GeneratedAt}}</div>

    {{if .Records}}
    <table>
      <thead><tr><th>Date</th><th>Clock In</th><th>Target Exit</th><th>Saved</th></tr></thead>
      <tbody>
      {{range $date, $rec := .Records}}
        <tr>
          <td>{{$date}}{{if eq $date $.ActiveKey}} &check;{{end}}</td>
          <td class="num">{{$rec.ClockIn}}</td>
          <td class="num" data-target="{{$date}}">...</td>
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

  // ---- Active record supplied by the server -----------------------------
  // .ActiveDateJS / .ActiveClockInJS are passed as plain strings; the
  // html/template JS context adds the surrounding double quotes and
  // escapes any inner special characters. The JS literal below is
  // therefore valid even for oddball input like "She said \"hi\"".
  var active = {
    date:    {{.ActiveDateJS}},
    clockIn: {{.ActiveClockInJS}}
  };
  // -----------------------------------------------------------------------

  var dateLabel    = document.getElementById('dateLabel');
  var clockInEl    = document.getElementById('clockIn');
  var targetEl     = document.getElementById('targetExit');
  var countdownEl  = document.getElementById('countdown');
  var statusEl     = document.getElementById('statusPill');

  var TARGET_MS = (6 * 60 + 45) * 60 * 1000;

  function pad(n) { return String(n).padStart(2, '0'); }
  function fmt12h(d) {
    if (!d || isNaN(d.getTime())) return '--:--:-- --';
    try {
      return d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true });
    } catch (e) { return '--:--:-- --'; }
  }
  function fmtDuration(ms) {
    if (ms < 0) ms = 0;
    var s = Math.floor(ms / 1000);
    return pad(Math.floor(s / 3600)) + ':' + pad(Math.floor((s % 3600) / 60)) + ':' + pad(s % 60);
  }
  function parseClockIn(s) {
    if (!s) return null;
    var m = String(s).trim().match(/^(\d{1,2}):(\d{2}):(\d{2})\s*(AM|PM)$/i);
    if (!m) return null;
    var hh = parseInt(m[1], 10), mm = parseInt(m[2], 10), ss = parseInt(m[3], 10), mer = m[4].toUpperCase();
    if (isNaN(hh) || isNaN(mm) || isNaN(ss) || hh < 1 || hh > 12) return null;
    if (mer === 'PM' && hh !== 12) hh += 12;
    if (mer === 'AM' && hh === 12) hh = 0;
    var now = new Date();
    return new Date(now.getFullYear(), now.getMonth(), now.getDate(), hh, mm, ss, 0);
  }

  var clockIn  = parseClockIn(active.clockIn);
  var target   = clockIn ? new Date(clockIn.getTime() + TARGET_MS) : null;

  if (!clockIn) {
    dateLabel.textContent = 'No data';
    statusEl.textContent  = 'Waiting for clock-in data...';
  } else {
    dateLabel.textContent = active.date || 'Today';
    clockInEl.textContent = fmt12h(clockIn);
    targetEl.textContent  = fmt12h(target);
  }

  function tick() {
    if (!clockIn) return;
    var now     = new Date();
    var remain  = target.getTime() - now.getTime();
    countdownEl.textContent = fmtDuration(remain);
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

  // ---- Per-row target computation ---------------------------------------
  var targetCells = document.querySelectorAll('td[data-target]');
  targetCells.forEach(function (cell) {
    var row = cell.closest('tr');
    if (!row) return;
    var clockCell = row.querySelectorAll('td')[1];
    if (!clockCell) return;
    var ci = parseClockIn(clockCell.textContent);
    cell.textContent = ci ? fmt12h(new Date(ci.getTime() + TARGET_MS)) : '-';
  });

  if (clockIn) {
    tick();
    setInterval(tick, 1000);
  }

  // Refresh the whole page once an hour to pick up server-side updates.
  setTimeout(function () { location.reload(); }, 60 * 60 * 1000);
})();
</script>
</body>
</html>`
