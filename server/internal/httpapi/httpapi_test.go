package httpapi

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/fahimimam/lunch-tracker/server/internal/auth"
	"github.com/fahimimam/lunch-tracker/server/internal/state"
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

func newHarness(t *testing.T, legacy bool) *harness {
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
		Store: hs.store, Auth: hs.auth, Now: clock, Legacy: legacy,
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
	hs := newHarness(t, false)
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
	hs := newHarness(t, false)
	_, _ = hs.auth.NewPairingCode()
	if rr, _ := hs.do("POST", "/api/lunch/v1/pair", "", `{"code":"ZZZZZZ"}`); rr.Code != http.StatusUnauthorized {
		t.Fatalf("wrong code: %d", rr.Code)
	}
}

func TestV1EndToEnd(t *testing.T) {
	hs := newHarness(t, false)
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
	hs := newHarness(t, false)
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

func TestLegacyRoutesOffByDefault(t *testing.T) {
	hs := newHarness(t, false)
	for _, p := range []string{"/api/lunch/state", "/api/lunch/widget"} {
		if rr, _ := hs.do("GET", p, "", ""); rr.Code != http.StatusNotFound {
			t.Errorf("GET %s with legacy off: %d", p, rr.Code)
		}
	}
	if rr, _ := hs.do("POST", "/api/lunch/clockin", "", `{"date":"2026-08-12","clockIn":"9:00:00 AM"}`); rr.Code == 200 {
		t.Error("legacy clockin must be disabled by default")
	}
}

func TestLegacyFlow(t *testing.T) {
	hs := newHarness(t, true)

	// Future clock-in (stale HRMS text) rejected; within slack accepted.
	if rr, _ := hs.do("POST", "/api/lunch/clockin", "", `{"date":"2026-08-12","clockIn":"5:00:00 PM"}`); rr.Code != 400 {
		t.Errorf("future clock-in: %d", rr.Code)
	}
	if rr, _ := hs.do("POST", "/api/lunch/clockin", "", `{"date":"2026-08-12","clockIn":"11:05:00 AM"}`); rr.Code != 200 {
		t.Errorf("within slack: %d %s", rr.Code, rr.Body)
	}
	if r, _ := hs.store.Get("2026-08-12"); r.Source != "hrms" {
		t.Errorf("legacy clockin should default to source hrms, got %q", r.Source)
	}
	// The widget's manual button cannot override HRMS.
	_, out := hs.do("POST", "/api/lunch/clockin", "", `{"date":"2026-08-12","clockIn":"9:00:00 AM","source":"manual"}`)
	if out["applied"] != false {
		t.Errorf("manual over hrms: %v", out)
	}

	// Leave then clear: must not resurrect a midnight clock-in.
	_, _ = hs.do("POST", "/api/lunch/leave", "", `{"date":"2026-08-12"}`)
	if r, _ := hs.store.Get("2026-08-12"); !r.Leave || r.ClockIn != "11:05:00 AM" {
		t.Errorf("leave must merge, got %+v", r)
	}
	_, _ = hs.do("POST", "/api/lunch/leave", "", `{"date":"2026-08-12","leave":false}`)
	_, out = hs.do("GET", "/api/lunch/state", "", "")
	if out["status"] != "ClockedIn" {
		t.Errorf("after clearing leave want ClockedIn, got %v", out["status"])
	}

	// Clock-out merges and requires a time.
	if rr, _ := hs.do("POST", "/api/lunch/clockout", "", `{"date":"2026-08-12"}`); rr.Code != 400 {
		t.Errorf("clockout without time: %d", rr.Code)
	}
	hs.now = time.Date(2026, 8, 12, 18, 0, 0, 0, time.UTC)
	if rr, _ := hs.do("POST", "/api/lunch/clockout", "", `{"date":"2026-08-12","clockOut":"6:00:00 PM"}`); rr.Code != 200 {
		t.Errorf("clockout: %d %s", rr.Code, rr.Body)
	}
	if r, _ := hs.store.Get("2026-08-12"); r.ClockIn != "11:05:00 AM" || r.ClockOut != "6:00:00 PM" {
		t.Errorf("clockout must keep clock-in: %+v", r)
	}
	if rr, _ := hs.do("POST", "/api/lunch/clockout", "", `{"date":"2026-08-11","clockOut":"6:00:00 PM"}`); rr.Code != 400 {
		t.Errorf("clockout without clock-in: %d", rr.Code)
	}
}

// Regression: the template passed int64 WorkedMS to helpers typed as
// time.Duration, so the ClockedOut variant failed to render.
func TestWidgetRendersEveryVariant(t *testing.T) {
	cases := []struct {
		name string
		rec  *state.Record
		now  time.Time
		want string
	}{
		{"not clocked in", nil, fixedNow, "NotClockedIn"},
		{"clocked in", &state.Record{ClockIn: "9:00:00 AM", Source: "hrms"}, fixedNow, "ClockedIn"},
		{"eligible", &state.Record{ClockIn: "9:00:00 AM", Source: "hrms"}, fixedNow.Add(6 * time.Hour), "Eligible"},
		{"clocked out", &state.Record{ClockIn: "9:00:00 AM", ClockOut: "4:30:00 PM", Source: "hrms"}, fixedNow.Add(7 * time.Hour), "7 hours, 30 mins"},
		{"leave", &state.Record{Leave: true}, fixedNow, "OnLeave"},
		{"weekend", nil, time.Date(2026, 8, 14, 11, 0, 0, 0, time.UTC), "Weekend"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			hs := newHarness(t, true)
			hs.now = c.now
			if c.rec != nil {
				rec := *c.rec
				if _, _, err := hs.store.Update(c.now.Format(state.DateLayout), func(state.Record) (state.Record, bool, error) {
					return rec, true, nil
				}); err != nil {
					t.Fatal(err)
				}
			}
			req := httptest.NewRequest("GET", "/api/lunch/widget", nil)
			rr := httptest.NewRecorder()
			hs.h.ServeHTTP(rr, req)
			body := rr.Body.String()
			if rr.Code != 200 || !strings.Contains(body, "</html>") || !strings.Contains(body, c.want) {
				t.Fatalf("code=%d, contains %q=%v, complete=%v", rr.Code, c.want, strings.Contains(body, c.want), strings.Contains(body, "</html>"))
			}
			if !strings.Contains(body, `var CLIENT_SECRET = "";`) {
				t.Error("widget must not embed a secret unless configured")
			}
		})
	}
}

func TestCORS(t *testing.T) {
	hs := newHarness(t, false)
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
	hs := newHarness(t, false)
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
	hs := newHarness(t, false)
	hs.h = New(Config{Store: hs.store, Auth: hs.auth, Now: func() time.Time { return hs.now }})
	if rr, _ := hs.do("GET", "/v1/state", "", ""); rr.Code != http.StatusUnauthorized {
		t.Errorf("root-mounted /v1/state: %d", rr.Code)
	}
	if rr, _ := hs.do("GET", "/api/lunch/v1/state", "", ""); rr.Code != http.StatusNotFound {
		t.Errorf("root-mounted should not serve /api/lunch/v1: %d", rr.Code)
	}

	// Default prefix also exposes healthz under it (for proxies that only forward the prefix).
	hs = newHarness(t, false)
	if rr, _ := hs.do("GET", "/api/lunch/healthz", "", ""); rr.Code != 200 {
		t.Errorf("/api/lunch/healthz: %d", rr.Code)
	}
}
