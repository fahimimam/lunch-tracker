// Package httpapi serves the API, the phone page, the guide and the
// extension download.
//
// Every route sits under Config.BasePath (default "/api/lunch"), so one
// reverse-proxy location can forward it from a domain that hosts other sites:
//
//	{base}/v1/pair       POST  public: one-time code -> bearer token
//	{base}/v1/unpair     POST  revoke the calling token
//	{base}/v1/state      GET   today's computed state
//	{base}/v1/days       GET   stored day records
//	{base}/v1/days/{d}   PUT / DELETE one day (merge rules in package state)
//	{base}/widget        GET   phone page (installable web app); pairs itself
//	{base}/ , {base}/guide GET how-to page for new users (also "/" when base is root)
//	{base}/download/*.zip GET  the Chrome extension, zipped from the embedded copy
//	{base}/healthz       GET   public liveness probe (also served at /healthz)
package httpapi

import (
	"bytes"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"html/template"
	"io/fs"
	"log"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/fahimimam/lunch-tracker/extension"

	"github.com/fahimimam/lunch-tracker/server/internal/auth"
	"github.com/fahimimam/lunch-tracker/server/internal/state"
	"github.com/fahimimam/lunch-tracker/server/internal/store"
)

//go:embed widget
var widgetFS embed.FS

//go:embed guide
var guideFS embed.FS

var guideTmpl = template.Must(template.ParseFS(guideFS, "guide/index.html"))

const maxBodyBytes = 16 << 10

// pageCSP keeps the phone page and the guide to their own origin: no inline
// script, no third parties, no framing.
const pageCSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; " +
	"connect-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"

// Config is everything the handlers need. Now must return times in the
// office timezone, because "today" is decided from it.
type Config struct {
	Store          *store.Store
	Auth           *auth.Store
	Now            func() time.Time
	AllowedOrigins []string // CORS allow-list; "scheme://*.host" and "chrome-extension://*" wildcards
	Version        string
	BasePath       string // URL prefix for all routes, e.g. "/api/lunch"; "" for root
}

// DefaultBasePath is the prefix used when LUNCH_BASE_PATH is unset.
const DefaultBasePath = "/api/lunch"

// CleanBasePath returns the prefix with a leading slash and no trailing
// slash. "" and "/" both mean the site root.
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
	assets fs.FS // phone page
	guide  fs.FS // guide page assets

	zipOnce sync.Once
	zipData []byte
	zipErr  error
}

// zipName includes the version so browsers never serve a stale cached copy.
func zipName() string { return "lunch-tracker-extension-" + extension.Version() + ".zip" }

// New returns the complete handler: all routes wrapped in CORS.
func New(cfg Config) http.Handler {
	assets, err := fs.Sub(widgetFS, "widget")
	if err != nil {
		panic(err) // the files are embedded at build time, so this can't happen
	}
	guide, err := fs.Sub(guideFS, "guide")
	if err != nil {
		panic(err)
	}
	s := &server{Config: cfg, assets: assets, guide: guide}

	mux := http.NewServeMux()
	b := cfg.BasePath
	mux.HandleFunc("GET /healthz", s.handleHealth)
	if b != "" {
		mux.HandleFunc("GET "+b+"/healthz", s.handleHealth)
	}
	if b == "" {
		mux.HandleFunc("GET /{$}", s.handleGuide)
	} else {
		mux.HandleFunc("GET /{$}", func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, b+"/", http.StatusFound)
		})
		mux.HandleFunc("GET "+b+"/{$}", s.handleGuide)
	}
	mux.HandleFunc("GET "+b+"/guide", s.handleGuide)
	mux.HandleFunc("GET "+b+"/guide/{$}", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, b+"/guide", http.StatusMovedPermanently)
	})
	mux.HandleFunc("GET "+b+"/guide/{file}", s.handleGuideAsset)
	mux.HandleFunc("GET "+b+"/download/{file}", s.handleDownload)

	mux.HandleFunc("POST "+b+"/v1/pair", s.handlePair)
	mux.HandleFunc("POST "+b+"/v1/unpair", s.requireToken(s.handleUnpair))
	mux.HandleFunc("GET "+b+"/v1/state", s.requireToken(s.handleState))
	mux.HandleFunc("GET "+b+"/v1/days", s.requireToken(s.handleListDays))
	mux.HandleFunc("PUT "+b+"/v1/days/{date}", s.requireToken(s.handlePutDay))
	mux.HandleFunc("DELETE "+b+"/v1/days/{date}", s.requireToken(s.handleDeleteDay))

	mux.HandleFunc("GET "+b+"/widget", s.handleWidgetAsset)
	mux.HandleFunc("GET "+b+"/widget/{$}", func(w http.ResponseWriter, r *http.Request) {
		// The page loads its assets by relative path, so it must live at
		// ".../widget" without the trailing slash.
		http.Redirect(w, r, b+"/widget", http.StatusMovedPermanently)
	})
	mux.HandleFunc("GET "+b+"/widget/{file}", s.handleWidgetAsset)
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
			h.Set("Access-Control-Allow-Headers", "Content-Type, Accept, Authorization")
			h.Set("Access-Control-Max-Age", "86400")
		}
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func bearer(r *http.Request) (string, bool) {
	tok, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	return strings.TrimSpace(tok), ok
}

func (s *server) requireToken(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		tok, ok := bearer(r)
		if !ok || s.Auth == nil {
			w.Header().Set("WWW-Authenticate", `Bearer realm="lunch-tracker"`)
			writeError(w, http.StatusUnauthorized, "missing bearer token")
			return
		}
		if _, valid := s.Auth.Verify(tok); !valid {
			w.Header().Set("WWW-Authenticate", `Bearer realm="lunch-tracker", error="invalid_token"`)
			writeError(w, http.StatusUnauthorized, "invalid or revoked token")
			return
		}
		next(w, r)
	}
}

// OriginAllowed reports whether origin matches any of the patterns.
func OriginAllowed(patterns []string, origin string) bool {
	for _, p := range patterns {
		if MatchOrigin(p, origin) {
			return true
		}
	}
	return false
}

// MatchOrigin checks origin against one CORS pattern. A pattern can be an
// exact origin, "https://*.example.com" (which also matches example.com),
// "chrome-extension://*", or a plain "http://host" that allows any port.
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

// handleUnpair revokes the caller's own token. The extension's "Disconnect"
// and the phone's "Unpair" use it; the owner can revoke any device from the
// CLI instead.
func (s *server) handleUnpair(w http.ResponseWriter, r *http.Request) {
	tok, _ := bearer(r)
	dev, err := s.Auth.RevokeToken(tok)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "invalid or revoked token")
		return
	}
	log.Printf("device %s (%q) unpaired itself", dev.ID, dev.Name)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "deviceId": dev.ID})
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

// applyPatch validates the patch, merges it by source priority and saves it.
// The response carries the stored record and whether the patch took effect.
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
// Phone page
// ---------------------------------------------------------------------------

// handleWidgetAsset serves the phone page's files. The HTML holds no data:
// the page pairs itself, then reads everything through the token-protected API.
func (s *server) handleWidgetAsset(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("file")
	if name == "" {
		name = "index.html"
	}
	if strings.ContainsAny(name, "/\\") || strings.HasPrefix(name, ".") {
		http.NotFound(w, r)
		return
	}
	b, err := fs.ReadFile(s.assets, name)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	h := w.Header()
	h.Set("Content-Type", contentType(name))
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Referrer-Policy", "no-referrer")
	if name == "index.html" {
		h.Set("Content-Security-Policy", pageCSP)
		h.Set("Cache-Control", "no-cache")
	} else {
		h.Set("Cache-Control", "public, max-age=3600")
	}
	_, _ = w.Write(b)
}

func contentType(name string) string {
	switch {
	case strings.HasSuffix(name, ".html"):
		return "text/html; charset=utf-8"
	case strings.HasSuffix(name, ".js"):
		return "text/javascript; charset=utf-8"
	case strings.HasSuffix(name, ".css"):
		return "text/css; charset=utf-8"
	case strings.HasSuffix(name, ".webmanifest"):
		return "application/manifest+json"
	case strings.HasSuffix(name, ".png"):
		return "image/png"
	}
	return "application/octet-stream"
}

// ---------------------------------------------------------------------------
// Guide page + extension download
// ---------------------------------------------------------------------------

func (s *server) handleGuide(w http.ResponseWriter, r *http.Request) {
	var buf bytes.Buffer
	err := guideTmpl.Execute(&buf, map[string]string{
		"Version":       extension.Version(),
		"ZipName":       zipName(),
		"ServerVersion": s.Version,
	})
	if err != nil {
		log.Printf("guide template: %v", err)
		writeError(w, http.StatusInternalServerError, "guide unavailable")
		return
	}
	h := w.Header()
	h.Set("Content-Type", "text/html; charset=utf-8")
	h.Set("Content-Security-Policy", pageCSP)
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Referrer-Policy", "no-referrer")
	h.Set("Cache-Control", "no-cache")
	_, _ = w.Write(buf.Bytes())
}

func (s *server) handleGuideAsset(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("file")
	if name == "index.html" || strings.ContainsAny(name, "/\\") || strings.HasPrefix(name, ".") {
		http.NotFound(w, r)
		return
	}
	b, err := fs.ReadFile(s.guide, name)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", contentType(name))
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "public, max-age=3600")
	_, _ = w.Write(b)
}

// handleDownload serves the extension zip under its versioned name or the
// unversioned alias. The zip is built once, on first request.
func (s *server) handleDownload(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("file")
	if name != zipName() && name != "lunch-tracker-extension.zip" {
		http.NotFound(w, r)
		return
	}
	s.zipOnce.Do(func() { s.zipData, s.zipErr = extension.Zip("lunch-tracker") })
	if s.zipErr != nil {
		log.Printf("extension zip: %v", s.zipErr)
		writeError(w, http.StatusInternalServerError, "download unavailable")
		return
	}
	h := w.Header()
	h.Set("Content-Type", "application/zip")
	h.Set("Content-Disposition", `attachment; filename="`+zipName()+`"`)
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Cache-Control", "no-cache")
	_, _ = w.Write(s.zipData)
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
