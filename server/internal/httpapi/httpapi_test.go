package httpapi

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/fahimimam/lunch-tracker/extension"
	"github.com/fahimimam/lunch-tracker/server/internal/auth"
	"github.com/fahimimam/lunch-tracker/server/internal/store"
)

// Wednesday 2026-08-12 11:00 UTC.
var fixedNow = time.Date(2026, 8, 12, 11, 0, 0, 0, time.UTC)

type harness struct {
	t     *testing.T
	h     http.Handler
	store *store.Store
	auth  *auth.Store
	now   time.Time
}

func newHarness(t *testing.T) *harness {
	t.Helper()
	dir := t.TempDir()
	hs := &harness{t: t, now: fixedNow}
	clock := func() time.Time { return hs.now }
	var err error
	if hs.store, err = store.Open(filepath.Join(dir, "data.json"), clock); err != nil {
		t.Fatal(err)
	}
	if hs.auth, err = auth.Open(filepath.Join(dir, "auth.json"), clock); err != nil {
		t.Fatal(err)
	}
	hs.h = New(Config{
		Store: hs.store, Auth: hs.auth, Now: clock,
		AllowedOrigins: []string{"chrome-extension://*", "http://localhost"},
		Version:        "test",
		BasePath:       DefaultBasePath,
	})
	return hs
}

func (hs *harness) do(method, path, token, body string) (*httptest.ResponseRecorder, map[string]any) {
	hs.t.Helper()
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	rr := httptest.NewRecorder()
	hs.h.ServeHTTP(rr, req)
	var out map[string]any
	_ = json.Unmarshal(rr.Body.Bytes(), &out)
	return rr, out
}

func (hs *harness) pair() string {
	hs.t.Helper()
	code, err := hs.auth.NewPairingCode()
	if err != nil {
		hs.t.Fatal(err)
	}
	rr, out := hs.do("POST", "/api/lunch/v1/pair", "", `{"code":"`+code+`","name":"test"}`)
	if rr.Code != http.StatusOK {
		hs.t.Fatalf("pair: %d %s", rr.Code, rr.Body)
	}
	return out["token"].(string)
}

func TestV1RequiresToken(t *testing.T) {
	hs := newHarness(t)
	for _, c := range []struct{ method, path, body string }{
		{"GET", "/api/lunch/v1/state", ""},
		{"GET", "/api/lunch/v1/days", ""},
		{"PUT", "/api/lunch/v1/days/2026-08-12", `{"leave":true}`},
		{"DELETE", "/api/lunch/v1/days/2026-08-12", ""},
	} {
		rr, _ := hs.do(c.method, c.path, "", c.body)
		if rr.Code != http.StatusUnauthorized || rr.Header().Get("WWW-Authenticate") == "" {
			t.Errorf("%s %s without token: %d", c.method, c.path, rr.Code)
		}
		rr, _ = hs.do(c.method, c.path, "lt_bogus", c.body)
		if rr.Code != http.StatusUnauthorized {
			t.Errorf("%s %s with bogus token: %d", c.method, c.path, rr.Code)
		}
	}
	if hs.store.Len() != 0 {
		t.Error("unauthenticated write reached the store")
	}
}

func TestPairWithWrongCode(t *testing.T) {
	hs := newHarness(t)
	_, _ = hs.auth.NewPairingCode()
	if rr, _ := hs.do("POST", "/api/lunch/v1/pair", "", `{"code":"ZZZZZZ"}`); rr.Code != http.StatusUnauthorized {
		t.Fatalf("wrong code: %d", rr.Code)
	}
}

func TestV1EndToEnd(t *testing.T) {
	hs := newHarness(t)
	tok := hs.pair()

	// auto clock-in, then HRMS replaces it, then a stale auto is ignored.
	rr, out := hs.do("PUT", "/api/lunch/v1/days/2026-08-12", tok, `{"clockIn":"10:05:00 AM","source":"auto"}`)
	if rr.Code != 200 || out["applied"] != true {
		t.Fatalf("auto: %d %v", rr.Code, out)
	}
	_, out = hs.do("PUT", "/api/lunch/v1/days/2026-08-12", tok, `{"clockIn":"9:31:02 AM","source":"hrms"}`)
	if out["applied"] != true {
		t.Fatalf("hrms should override auto: %v", out)
	}
	_, out = hs.do("PUT", "/api/lunch/v1/days/2026-08-12", tok, `{"clockIn":"10:30:00 AM","source":"auto"}`)
	if out["applied"] != false || out["reason"] == nil {
		t.Fatalf("auto must not override hrms: %v", out)
	}

	rr, out = hs.do("GET", "/api/lunch/v1/state", tok, "")
	if rr.Code != 200 || out["status"] != "ClockedIn" || out["clockIn"] != "9:31:02 AM" || out["source"] != "hrms" {
		t.Fatalf("state: %d %v", rr.Code, out)
	}

	hs.now = time.Date(2026, 8, 12, 17, 0, 0, 0, time.UTC)
	_, out = hs.do("GET", "/api/lunch/v1/state", tok, "")
	if out["status"] != "Eligible" {
		t.Errorf("after 6h45m: %v", out["status"])
	}

	_, _ = hs.do("PUT", "/api/lunch/v1/days/2026-08-12", tok, `{"clockOut":"5:00:00 PM"}`)
	_, out = hs.do("GET", "/api/lunch/v1/state", tok, "")
	if out["status"] != "ClockedOut" || out["eligible"] != true {
		t.Errorf("after clock-out: %v", out)
	}

	rr, out = hs.do("GET", "/api/lunch/v1/days", tok, "")
	if days, _ := out["days"].(map[string]any); rr.Code != 200 || len(days) != 1 {
		t.Errorf("days: %v", out)
	}

	if rr, _ := hs.do("DELETE", "/api/lunch/v1/days/2026-08-12", tok, ""); rr.Code != 200 || hs.store.Len() != 0 {
		t.Errorf("delete: %d, len=%d", rr.Code, hs.store.Len())
	}
}

func TestV1Validation(t *testing.T) {
	hs := newHarness(t)
	tok := hs.pair()
	for _, c := range []struct{ path, body string }{
		{"/api/lunch/v1/days/2026-08-12", `{"clockIn":"1:15:08 PM","source":"hrms"}`}, // stale future
		{"/api/lunch/v1/days/2026-08-13", `{"leave":true}`},                           // future date
		{"/api/lunch/v1/days/2026-08-12", `{"clockIn":"9:00:00 AM"}`},                 // no source
		{"/api/lunch/v1/days/2026-08-12", `{"clockOut":"5:00:00 PM"}`},                // no clock-in yet
		{"/api/lunch/v1/days/2026-08-12", `{"clockIn":"9:00:00 AM","source":"hrms","extra":1}`},
		{"/api/lunch/v1/days/2026-08-12", `{}`},
		{"/api/lunch/v1/days/bad", `{"leave":true}`},
	} {
		if rr, _ := hs.do("PUT", c.path, tok, c.body); rr.Code != http.StatusBadRequest {
			t.Errorf("PUT %s %s: %d %s", c.path, c.body, rr.Code, rr.Body)
		}
	}
	if hs.store.Len() != 0 {
		t.Error("invalid writes reached the store")
	}
}

func TestCORS(t *testing.T) {
	hs := newHarness(t)
	req := httptest.NewRequest("OPTIONS", "/api/lunch/v1/state", nil)
	req.Header.Set("Origin", "chrome-extension://abcdefghijklmnop")
	rr := httptest.NewRecorder()
	hs.h.ServeHTTP(rr, req)
	if rr.Code != 204 || rr.Header().Get("Access-Control-Allow-Origin") != "chrome-extension://abcdefghijklmnop" ||
		!strings.Contains(rr.Header().Get("Access-Control-Allow-Headers"), "Authorization") {
		t.Errorf("preflight: %d %v", rr.Code, rr.Header())
	}
	req = httptest.NewRequest("GET", "/healthz", nil)
	req.Header.Set("Origin", "https://evil.example")
	rr = httptest.NewRecorder()
	hs.h.ServeHTTP(rr, req)
	if rr.Header().Get("Access-Control-Allow-Origin") != "" {
		t.Error("disallowed origin got CORS headers")
	}
}

func TestMatchOrigin(t *testing.T) {
	cases := []struct {
		pattern, origin string
		want            bool
	}{
		{"https://app.example.com", "https://app.example.com", true},
		{"https://app.example.com", "https://other.example.com", false},
		{"https://*.example.com", "https://hr.example.com", true},
		{"https://*.example.com", "https://example.com", true},
		{"https://*.example.com", "http://hr.example.com", false}, // scheme must match
		{"https://*.example.com", "https://notexample.com", false},
		{"https://*.example.com", "https://example.com.evil.test", false},
		{"https://*.example.com", "https://evil.test/x.example.com", false},
		{"chrome-extension://*", "chrome-extension://abcdefghijklmnop", true},
		{"chrome-extension://*", "https://app.example.com", false},
		{"http://localhost", "http://localhost", true},
		{"http://localhost", "http://localhost:8080", true},
		{"http://localhost", "http://localhost.evil.test", false},
		{"", "https://anything.test", false},
		{"https://*.example.com", "", false},
	}
	for _, c := range cases {
		if got := MatchOrigin(c.pattern, c.origin); got != c.want {
			t.Errorf("MatchOrigin(%q, %q) = %v, want %v", c.pattern, c.origin, got, c.want)
		}
	}
}

func TestHealthz(t *testing.T) {
	hs := newHarness(t)
	rr, out := hs.do("GET", "/healthz", "", "")
	if rr.Code != 200 || out["ok"] != true || out["version"] != "test" {
		t.Errorf("healthz: %d %v", rr.Code, out)
	}
}

func TestBasePath(t *testing.T) {
	for in, want := range map[string]string{"": "", "/": "", "/api/lunch": "/api/lunch", "/api/lunch/": "/api/lunch", "/x": "/x"} {
		if got, err := CleanBasePath(in); err != nil || got != want {
			t.Errorf("CleanBasePath(%q) = %q, %v; want %q", in, got, err, want)
		}
	}
	for _, bad := range []string{"api", "/a b", "/a//b", "/a?x"} {
		if _, err := CleanBasePath(bad); err == nil {
			t.Errorf("CleanBasePath(%q) should fail", bad)
		}
	}

	// Root-mounted deployment: v1 lives at /v1, nothing under /api/lunch.
	hs := newHarness(t)
	hs.h = New(Config{Store: hs.store, Auth: hs.auth, Now: func() time.Time { return hs.now }})
	if rr, _ := hs.do("GET", "/v1/state", "", ""); rr.Code != http.StatusUnauthorized {
		t.Errorf("root-mounted /v1/state: %d", rr.Code)
	}
	if rr, _ := hs.do("GET", "/api/lunch/v1/state", "", ""); rr.Code != http.StatusNotFound {
		t.Errorf("root-mounted should not serve /api/lunch/v1: %d", rr.Code)
	}

	// Default prefix also exposes healthz under it (for proxies that only forward the prefix).
	hs = newHarness(t)
	if rr, _ := hs.do("GET", "/api/lunch/healthz", "", ""); rr.Code != 200 {
		t.Errorf("/api/lunch/healthz: %d", rr.Code)
	}
}

func TestLegacyRoutesAreGone(t *testing.T) {
	hs := newHarness(t)
	for _, c := range []struct{ method, path, body string }{
		{"POST", "/api/lunch/clockin", `{"date":"2026-08-12","clockIn":"9:00:00 AM"}`},
		{"POST", "/api/lunch/clockout", `{"date":"2026-08-12","clockOut":"5:00:00 PM"}`},
		{"POST", "/api/lunch/leave", `{"date":"2026-08-12"}`},
		{"GET", "/api/lunch/state", ""},
	} {
		if rr, _ := hs.do(c.method, c.path, "", c.body); rr.Code < 400 {
			t.Errorf("%s %s still answers %d", c.method, c.path, rr.Code)
		}
	}
	if hs.store.Len() != 0 {
		t.Error("an unauthenticated write reached the store")
	}
}

// Leave and clock-out edits on a day that already has a clock-in.
func TestLeaveAndClockOutMerge(t *testing.T) {
	hs := newHarness(t)
	tok := hs.pair()
	put := func(body string) map[string]any {
		_, out := hs.do("PUT", "/api/lunch/v1/days/2026-08-12", tok, body)
		return out
	}
	put(`{"clockIn":"9:05:00 AM","source":"hrms"}`)
	put(`{"leave":true}`)
	if r, _ := hs.store.Get("2026-08-12"); !r.Leave || r.ClockIn != "9:05:00 AM" {
		t.Errorf("leave must merge with the clock-in, got %+v", r)
	}
	put(`{"leave":false}`)
	_, st := hs.do("GET", "/api/lunch/v1/state", tok, "")
	if st["status"] != "ClockedIn" {
		t.Errorf("clearing leave must restore the clock-in, got %v", st["status"])
	}
	hs.now = time.Date(2026, 8, 12, 18, 0, 0, 0, time.UTC)
	put(`{"clockOut":"6:00:00 PM"}`)
	put(`{"clockIn":"9:05:00 AM","source":"hrms"}`) // HRMS re-read must not wipe the clock-out
	if r, _ := hs.store.Get("2026-08-12"); r.ClockOut != "6:00:00 PM" {
		t.Errorf("clock-out lost: %+v", r)
	}
	// Leave-only day, then cleared: no phantom midnight clock-in.
	put2 := func(body string) { hs.do("PUT", "/api/lunch/v1/days/2026-08-11", tok, body) }
	put2(`{"leave":true}`)
	put2(`{"leave":false}`)
	if _, ok := hs.store.Get("2026-08-11"); ok {
		t.Error("cleared leave-only day should be deleted")
	}
}

func TestUnpairRevokesOwnToken(t *testing.T) {
	hs := newHarness(t)
	tok := hs.pair()
	other := hs.pair()
	if rr, _ := hs.do("POST", "/api/lunch/v1/unpair", tok, ""); rr.Code != 200 {
		t.Fatalf("unpair: %d", rr.Code)
	}
	if rr, _ := hs.do("GET", "/api/lunch/v1/state", tok, ""); rr.Code != http.StatusUnauthorized {
		t.Errorf("unpaired token still works: %d", rr.Code)
	}
	if rr, _ := hs.do("GET", "/api/lunch/v1/state", other, ""); rr.Code != 200 {
		t.Errorf("other device must stay paired: %d", rr.Code)
	}
	if rr, _ := hs.do("POST", "/api/lunch/v1/unpair", "", ""); rr.Code != http.StatusUnauthorized {
		t.Errorf("unpair without token: %d", rr.Code)
	}
}

func TestPhonePage(t *testing.T) {
	hs := newHarness(t)
	get := func(path string) *httptest.ResponseRecorder {
		rr := httptest.NewRecorder()
		hs.h.ServeHTTP(rr, httptest.NewRequest("GET", path, nil))
		return rr
	}
	rr := get("/api/lunch/widget")
	if rr.Code != 200 || !strings.HasPrefix(rr.Header().Get("Content-Type"), "text/html") {
		t.Fatalf("widget: %d %s", rr.Code, rr.Header().Get("Content-Type"))
	}
	csp := rr.Header().Get("Content-Security-Policy")
	if !strings.Contains(csp, "script-src 'self'") || !strings.Contains(csp, "frame-ancestors 'none'") {
		t.Errorf("weak CSP: %q", csp)
	}
	if strings.Contains(rr.Body.String(), "<script>") || strings.Contains(rr.Body.String(), "onclick") {
		t.Error("inline script in the phone page would be blocked by its CSP")
	}
	for path, ct := range map[string]string{
		"/api/lunch/widget/app.js":               "text/javascript",
		"/api/lunch/widget/style.css":            "text/css",
		"/api/lunch/widget/manifest.webmanifest": "application/manifest+json",
		"/api/lunch/widget/icon-192.png":         "image/png",
		"/api/lunch/widget/icon-512.png":         "image/png",
	} {
		if rr := get(path); rr.Code != 200 || !strings.HasPrefix(rr.Header().Get("Content-Type"), ct) {
			t.Errorf("%s: %d %s", path, rr.Code, rr.Header().Get("Content-Type"))
		}
	}
	for _, bad := range []string{"/api/lunch/widget/nope.js", "/api/lunch/widget/..%2fhttpapi.go", "/api/lunch/widget/.hidden"} {
		if rr := get(bad); rr.Code != 404 {
			t.Errorf("%s: %d, want 404", bad, rr.Code)
		}
	}
	if rr := get("/api/lunch/widget/"); rr.Code != http.StatusMovedPermanently || rr.Header().Get("Location") != "/api/lunch/widget" {
		t.Errorf("trailing slash: %d -> %q", rr.Code, rr.Header().Get("Location"))
	}
}

func TestGuidePage(t *testing.T) {
	for _, base := range []string{"/api/lunch", ""} {
		hs := newHarness(t)
		hs.h = New(Config{Store: hs.store, Auth: hs.auth, Now: func() time.Time { return hs.now }, BasePath: base, Version: "test"})
		get := func(path string) *httptest.ResponseRecorder {
			rr := httptest.NewRecorder()
			hs.h.ServeHTTP(rr, httptest.NewRequest("GET", path, nil))
			return rr
		}
		for _, p := range []string{base + "/", base + "/guide"} {
			rr := get(p)
			body := rr.Body.String()
			if rr.Code != 200 || !strings.Contains(body, "How to install") || !strings.Contains(body, "v"+extension.Version()) {
				t.Fatalf("[%q] %s: %d", base, p, rr.Code)
			}
			if !strings.Contains(rr.Header().Get("Content-Security-Policy"), "script-src 'self'") || strings.Contains(body, "<script") {
				t.Errorf("[%q] guide must be script-free under a strict CSP", base)
			}
			// Every relative asset/link on the page must resolve from this URL.
			dir := p[:strings.LastIndex(p, "/")+1]
			for _, m := range regexp.MustCompile(`(?:src|href)="([a-z][^"#:]*)"`).FindAllStringSubmatch(body, -1) {
				if rr := get(dir + m[1]); rr.Code != 200 {
					t.Errorf("[%q] %s references %s → %d", base, p, dir+m[1], rr.Code)
				}
			}
		}
		if base != "" {
			if rr := get("/"); rr.Code != http.StatusFound || rr.Header().Get("Location") != base+"/" {
				t.Errorf("root should redirect to the guide: %d %q", rr.Code, rr.Header().Get("Location"))
			}
		}
		if rr := get(base + "/guide/"); rr.Code != http.StatusMovedPermanently {
			t.Errorf("[%q] /guide/ should redirect: %d", base, rr.Code)
		}
		if rr := get(base + "/guide/index.html"); rr.Code != 404 {
			t.Errorf("[%q] raw template must not be served: %d", base, rr.Code)
		}
		for _, name := range []string{zipName(), "lunch-tracker-extension.zip"} {
			rr := get(base + "/download/" + name)
			if rr.Code != 200 || rr.Header().Get("Content-Type") != "application/zip" || !bytes.HasPrefix(rr.Body.Bytes(), []byte("PK")) ||
				!strings.Contains(rr.Header().Get("Content-Disposition"), zipName()) {
				t.Errorf("[%q] download %s: %d %v", base, name, rr.Code, rr.Header())
			}
		}
		if rr := get(base + "/download/other.zip"); rr.Code != 404 {
			t.Errorf("[%q] unknown download: %d", base, rr.Code)
		}
	}
}
