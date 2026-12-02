// Package httpapi wires the HTTP routes.
//
// All app routes live under Config.BasePath (default "/api/lunch") so a
// reverse proxy can forward a single path prefix on a domain that also
// serves other sites:
//
//	{base}/v1/*        token-authenticated API (pairing, state, day records)
//	{base}/healthz     public liveness probe (also served at /healthz)
//	/api/lunch/{clockin,clockout,leave,state,widget}
//	                   legacy unauthenticated API, only when Config.Legacy
//	                   is set (fixed paths: old clients hardcode them)
package httpapi

import (
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"html/template"
	"log"
	"net/http"
	"strings"
	"time"

	"github.com/fahimimam/lunch-tracker/contract"
	"github.com/fahimimam/lunch-tracker/server/internal/auth"
	"github.com/fahimimam/lunch-tracker/server/internal/state"
	"github.com/fahimimam/lunch-tracker/server/internal/store"
)

//go:embed widget.go.tmpl
var widgetHTML string

const maxBodyBytes = 16 << 10

// Config is everything the handlers need. Now must return times in the
// server's configured local timezone.
type Config struct {
	Store          *store.Store
	Auth           *auth.Store
	Now            func() time.Time
	AllowedOrigins []string // CORS allow-list; "scheme://*.host" and "chrome-extension://*" wildcards
	Legacy         bool     // serve /api/lunch/* (unauthenticated) and the legacy widget
	LegacySecret   string   // X-Client-Secret value echoed into the legacy widget, if a proxy still demands it
	Version        string
	BasePath       string // URL prefix for app routes, e.g. "/api/lunch"; "" for root
}

// DefaultBasePath matches the prefix existing deployments already proxy.
const DefaultBasePath = "/api/lunch"

// CleanBasePath normalises a configured prefix: leading slash, no
// trailing slash, "" or "/" meaning root.
func CleanBasePath(p string) (string, error) {
	p = strings.TrimSpace(p)
	if p == "" || p == "/" {
		return "", nil
	}
	if !strings.HasPrefix(p, "/") || strings.ContainsAny(p, " ?#{}") || strings.Contains(p, "//") {
		return "", fmt.Errorf("invalid base path %q: want something like /api/lunch", p)
	}
	return strings.TrimSuffix(p, "/"), nil
}

type server struct {
	Config
	tmpl *template.Template
}

// New returns the full handler (routes + CORS).
func New(cfg Config) http.Handler {
	s := &server{Config: cfg}
	s.tmpl = template.Must(template.New("widget").Funcs(template.FuncMap{
		"targetExitFor": func(r state.Record) string {
			return state.TargetExit(r, s.Now().Location())
		},
		"formatHMSSimple": func(ms int64) string { return state.FormatHM(time.Duration(ms) * time.Millisecond) },
		"formatWorkedHM":  func(ms int64) string { return state.FormatWorkedHM(time.Duration(ms) * time.Millisecond) },
	}).Parse(widgetHTML))

	mux := http.NewServeMux()
	b := cfg.BasePath
	mux.HandleFunc("GET /healthz", s.handleHealth)
	if b != "" {
		mux.HandleFunc("GET "+b+"/healthz", s.handleHealth)
	}
	mux.HandleFunc("GET /{$}", s.handleIndex)

	mux.HandleFunc("POST "+b+"/v1/pair", s.handlePair)
	mux.HandleFunc("GET "+b+"/v1/state", s.requireToken(s.handleState))
	mux.HandleFunc("GET "+b+"/v1/days", s.requireToken(s.handleListDays))
	mux.HandleFunc("PUT "+b+"/v1/days/{date}", s.requireToken(s.handlePutDay))
	mux.HandleFunc("DELETE "+b+"/v1/days/{date}", s.requireToken(s.handleDeleteDay))

	if cfg.Legacy {
		mux.HandleFunc("POST /api/lunch/clockin", s.handleLegacyClockIn)
		mux.HandleFunc("POST /api/lunch/clockout", s.handleLegacyClockOut)
		mux.HandleFunc("POST /api/lunch/leave", s.handleLegacyLeave)
		mux.HandleFunc("GET /api/lunch/state", s.handleState)
		mux.HandleFunc("GET /api/lunch/widget", s.handleWidget)
	}
	return s.withCORS(mux)
}

// ---------------------------------------------------------------------------
// Middleware
// ---------------------------------------------------------------------------

func (s *server) withCORS(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if origin := r.Header.Get("Origin"); origin != "" && OriginAllowed(s.AllowedOrigins, origin) {
			h := w.Header()
			h.Set("Access-Control-Allow-Origin", origin)
			h.Add("Vary", "Origin")
			h.Set("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
			h.Set("Access-Control-Allow-Headers", "Content-Type, Accept, Authorization, X-Client-Secret")
			h.Set("Access-Control-Max-Age", "86400")
		}
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func (s *server) requireToken(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		tok, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
		if !ok || s.Auth == nil {
			w.Header().Set("WWW-Authenticate", `Bearer realm="lunch-tracker"`)
			writeError(w, http.StatusUnauthorized, "missing bearer token")
			return
		}
		if _, valid := s.Auth.Verify(strings.TrimSpace(tok)); !valid {
			w.Header().Set("WWW-Authenticate", `Bearer realm="lunch-tracker", error="invalid_token"`)
			writeError(w, http.StatusUnauthorized, "invalid or revoked token")
			return
		}
		next(w, r)
	}
}

// OriginAllowed reports whether origin matches any pattern.
func OriginAllowed(patterns []string, origin string) bool {
	for _, p := range patterns {
		if MatchOrigin(p, origin) {
			return true
		}
	}
	return false
}

// MatchOrigin matches one CORS pattern. Supported: exact origins,
// "https://*.example.com" (also matches the apex), "chrome-extension://*",
// and "http://localhost"-style prefixes (any port).
func MatchOrigin(pattern, origin string) bool {
	if pattern == origin {
		return true
	}
	if pattern == "chrome-extension://*" {
		return strings.HasPrefix(origin, "chrome-extension://")
	}
	for _, scheme := range []string{"https://", "http://"} {
		if rest, ok := strings.CutPrefix(pattern, scheme+"*."); ok {
			host, ok := strings.CutPrefix(origin, scheme)
			if !ok || strings.ContainsAny(host, "/?#@") {
				return false
			}
			return host == rest || strings.HasSuffix(host, "."+rest)
		}
	}
	if strings.HasPrefix(pattern, "http://") {
		return origin == pattern || strings.HasPrefix(origin, pattern+":")
	}
	return false
}

// ---------------------------------------------------------------------------
// v1 handlers
// ---------------------------------------------------------------------------

func (s *server) handlePair(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Code string `json:"code"`
		Name string `json:"name"`
	}
	if !decodeJSON(w, r, &body) {
		return
	}
	if s.Auth == nil {
		writeError(w, http.StatusServiceUnavailable, "pairing is not configured")
		return
	}
	token, dev, err := s.Auth.Pair(body.Code, body.Name)
	switch {
	case errors.Is(err, auth.ErrNoPendingCode), errors.Is(err, auth.ErrBadCode):
		writeError(w, http.StatusUnauthorized, err.Error())
		return
	case err != nil:
		log.Printf("pair: %v", err)
		writeError(w, http.StatusInternalServerError, "pairing failed")
		return
	}
	log.Printf("paired device %s (%q)", dev.ID, dev.Name)
	writeJSON(w, http.StatusOK, map[string]any{"token": token, "deviceId": dev.ID, "name": dev.Name})
}

func (s *server) handleState(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, state.Compute(s.Store.Snapshot(), s.Now()))
}

func (s *server) handleListDays(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{"days": s.Store.Snapshot()})
}

func (s *server) handlePutDay(w http.ResponseWriter, r *http.Request) {
	var p state.Patch
	if !decodeJSON(w, r, &p) {
		return
	}
	s.applyPatch(w, r.PathValue("date"), p)
}

func (s *server) handleDeleteDay(w http.ResponseWriter, r *http.Request) {
	date := r.PathValue("date")
	if _, err := state.ParseDate(date, s.Now().Location()); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if err := s.Store.Delete(date); err != nil {
		log.Printf("store.Delete: %v", err)
		writeError(w, http.StatusInternalServerError, "persistence failure")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "date": date})
}

// applyPatch validates, merges with source priority, persists, and
// answers with the stored record plus whether the patch took effect.
func (s *server) applyPatch(w http.ResponseWriter, date string, p state.Patch) {
	now := s.Now()
	if err := state.Validate(date, p, now); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	rec, applied, err := s.Store.Update(date, func(cur state.Record) (state.Record, bool, error) {
		return state.Apply(cur, p)
	})
	switch {
	case errors.Is(err, state.ErrNoClockIn):
		writeError(w, http.StatusBadRequest, fmt.Sprintf("%v (%s)", err, date))
		return
	case err != nil:
		log.Printf("store.Update(%s): %v", date, err)
		writeError(w, http.StatusInternalServerError, "persistence failure")
		return
	}
	resp := map[string]any{"ok": true, "applied": applied, "record": rec, "savedAt": rec.SavedAt}
	if !applied {
		resp["reason"] = "a clock-in from a higher-priority source is already stored"
	}
	writeJSON(w, http.StatusOK, resp)
}

// ---------------------------------------------------------------------------
// Legacy handlers (old userscript, old extension, legacy widget)
// ---------------------------------------------------------------------------

func (s *server) handleLegacyClockIn(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Date    string `json:"date"`
		ClockIn string `json:"clockIn"`
		Source  string `json:"source"`
	}
	if !decodeJSON(w, r, &body) {
		return
	}
	if body.Source == "" {
		body.Source = contract.SourceHRMS // the userscript reads HRMS
	}
	s.applyPatch(w, body.Date, state.Patch{ClockIn: &body.ClockIn, Source: body.Source})
}

func (s *server) handleLegacyClockOut(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Date     string `json:"date"`
		ClockOut string `json:"clockOut"`
	}
	if !decodeJSON(w, r, &body) {
		return
	}
	if strings.TrimSpace(body.ClockOut) == "" {
		writeError(w, http.StatusBadRequest, "clockOut is required (h:mm:ss AM/PM)")
		return
	}
	s.applyPatch(w, body.Date, state.Patch{ClockOut: &body.ClockOut})
}

func (s *server) handleLegacyLeave(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Date  string `json:"date"`
		Leave *bool  `json:"leave"` // absent means true (original API)
	}
	if !decodeJSON(w, r, &body) {
		return
	}
	want := true
	if body.Leave != nil {
		want = *body.Leave
	}
	s.applyPatch(w, body.Date, state.Patch{Leave: &want})
}

func (s *server) handleWidget(w http.ResponseWriter, r *http.Request) {
	now := s.Now()
	data := struct {
		GeneratedAt  string
		State        state.State
		Records      map[string]state.Record
		LegacySecret string
	}{now.Format(time.RFC3339), state.Compute(s.Store.Snapshot(), now), s.Store.Snapshot(), s.LegacySecret}

	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	if err := s.tmpl.Execute(w, data); err != nil {
		log.Printf("widget template: %v", err)
	}
}

// ---------------------------------------------------------------------------
// Misc
// ---------------------------------------------------------------------------

func (s *server) handleIndex(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	widget := ""
	if s.Legacy {
		widget = `<li><a href="/api/lunch/widget">Widget</a></li>`
	}
	fmt.Fprintf(w, `<!doctype html><meta charset="utf-8"><title>Lunch Tracker</title>
<h1>Lunch Tracker</h1><ul>%s<li><a href="/healthz">/healthz</a></li></ul>`, widget)
}

func (s *server) handleHealth(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":      true,
		"version": s.Version,
		"time":    s.Now().Format(time.RFC3339),
	})
}

func decodeJSON(w http.ResponseWriter, r *http.Request, dst any) bool {
	if ct := r.Header.Get("Content-Type"); ct != "" && !strings.HasPrefix(ct, "application/json") {
		writeError(w, http.StatusUnsupportedMediaType, "Content-Type must be application/json")
		return false
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxBodyBytes)
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
		return false
	}
	return true
}

func writeError(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]string{"error": msg})
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}
