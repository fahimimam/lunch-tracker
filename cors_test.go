package main

import "testing"

// TestMatchOrigin pins the CORS pattern matcher. These patterns are
// used by the userscript running on HRMS and the LunchLine new-tab
// page; if they ever change without updating the matcher, the
// frontend silently breaks.
//
// Note: wildcard patterns (`https://*.suffix`) match any host that
// ends with `.suffix` regardless of scheme. That's a deliberate
// trade-off — suffix matching is simpler and the allow-list is
// small enough that mistakes are easy to spot in review.
func TestMatchOrigin(t *testing.T) {
	cases := []struct {
		pattern, origin string
		want            bool
	}{
		// Exact match
		{"https://fahimimam.sytes.net", "https://fahimimam.sytes.net", true},
		{"https://fahimimam.sytes.net", "https://other.example.com", false},

		// Wildcard subdomain (suffix match, scheme-agnostic by design)
		{"https://*.pathao.com", "https://hr.pathao.com", true},
		{"https://*.pathao.com", "https://people.pathao.com", true},
		{"https://*.pathao.com", "http://hr.pathao.com", true}, // see note above
		{"https://*.pathao.com", "https://notpathao.com", false},
		{"https://*.pathao.com", "https://malicious.com/pathao.com", false},

		// Chrome-extension wildcard -- matches any extension ID since
		// MV3 origins are assigned per-install and we ship the URL.
		{"chrome-extension://*", "chrome-extension://ogaoilfhjemamcjcfjmiekafkkbeegog", true},
		{"chrome-extension://*", "chrome-extension://abcdefghijklmnop", true},
		{"chrome-extension://*", "https://fahimimam.sytes.net", false},

		// Plain http prefix
		{"http://localhost", "http://localhost:8080", true},
		{"http://localhost", "http://other.example.com", false},

		// Empty / unknown patterns
		{"", "https://anything.com", false},
		{"https://*.pathao.com", "", false},
	}
	for _, c := range cases {
		got := matchOrigin(c.pattern, c.origin)
		if got != c.want {
			t.Errorf("matchOrigin(%q, %q) = %v, want %v", c.pattern, c.origin, got, c.want)
		}
	}
}

// TestOriginAllowed exercises the full allow-list using the package
// default so we notice if someone adds a bad pattern.
func TestOriginAllowed(t *testing.T) {
	cases := []struct {
		origin string
		want   bool
	}{
		{"https://fahimimam.sytes.net", true},
		{"https://hr.pathao.com", true},
		{"https://people.pathao.com", true},
		{"https://www.google.com", true},
		{"http://localhost:3000", true},
		{"http://127.0.0.1:5000", true},
		{"chrome-extension://ogaoilfhjemamcjcfjmiekafkkbeegog", true},
		// Negative
		{"https://evil.example.com", false},
		{"https://pathao.com.evil.example", false},
		{"", false},
	}
	for _, c := range cases {
		got := originAllowed(c.origin)
		if got != c.want {
			t.Errorf("originAllowed(%q) = %v, want %v", c.origin, got, c.want)
		}
	}
}

// TestOriginOrStar chooses "*" for non-credentialed, non-origin
// requests (curl, server-to-server) and echoes the origin back
// otherwise. The browser sets Origin; if it's empty we still let
// requests through without CORS enforcement.
func TestOriginOrStar(t *testing.T) {
	if got := originOrStar(""); got != "*" {
		t.Errorf("originOrStar(\"\") = %q, want \"*\"", got)
	}
	if got := originOrStar("https://<your-domain>"); got != "https://<your-domain>" {
		t.Errorf("originOrStar(present) = %q, want echo", got)
	}
}