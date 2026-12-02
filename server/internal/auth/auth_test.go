package auth

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

type clock struct{ t time.Time }

func (c *clock) Now() time.Time { return c.t }

func newStore(t *testing.T) (*Store, *clock, string) {
	t.Helper()
	c := &clock{t: time.Date(2026, 8, 12, 9, 0, 0, 0, time.UTC)}
	path := filepath.Join(t.TempDir(), "auth.json")
	s, err := Open(path, c.Now)
	if err != nil {
		t.Fatal(err)
	}
	return s, c, path
}

func TestPairVerifyRevoke(t *testing.T) {
	s, _, path := newStore(t)
	code, err := s.NewPairingCode()
	if err != nil || len(code) != codeLength {
		t.Fatalf("code=%q err=%v", code, err)
	}
	token, dev, err := s.Pair(strings.ToLower(" "+code+" "), "Chrome @ office")
	if err != nil {
		t.Fatalf("Pair: %v", err)
	}
	if !strings.HasPrefix(token, tokenPrefix) || len(token) < 40 {
		t.Errorf("weak token %q", token)
	}
	if got, ok := s.Verify(token); !ok || got.ID != dev.ID {
		t.Fatal("fresh token should verify")
	}
	if _, ok := s.Verify(token + "x"); ok {
		t.Error("tampered token verified")
	}
	if _, ok := s.Verify(""); ok {
		t.Error("empty token verified")
	}

	// The code is single-use.
	if _, _, err := s.Pair(code, "again"); !errors.Is(err, ErrNoPendingCode) {
		t.Errorf("reused code: err=%v", err)
	}

	// Nothing secret is stored in clear text.
	raw, _ := os.ReadFile(path)
	if strings.Contains(string(raw), token) || strings.Contains(string(raw), code) {
		t.Error("auth.json contains a clear-text secret")
	}
	if fi, _ := os.Stat(path); fi.Mode().Perm() != 0o600 {
		t.Errorf("auth.json perm = %v, want 0600", fi.Mode().Perm())
	}

	if err := s.Revoke(dev.ID); err != nil {
		t.Fatal(err)
	}
	if _, ok := s.Verify(token); ok {
		t.Error("revoked token still verifies")
	}
	if err := s.Revoke(dev.ID); !errors.Is(err, ErrNotFound) {
		t.Errorf("double revoke: %v", err)
	}
}

func TestCodeExpires(t *testing.T) {
	s, c, _ := newStore(t)
	code, _ := s.NewPairingCode()
	c.t = c.t.Add(CodeTTL + time.Second)
	if _, _, err := s.Pair(code, "late"); !errors.Is(err, ErrBadCode) {
		t.Fatalf("expired code: err=%v", err)
	}
}

func TestWrongGuessesBurnCode(t *testing.T) {
	s, _, _ := newStore(t)
	code, _ := s.NewPairingCode()
	for i := 0; i < maxCodeTries; i++ {
		if _, _, err := s.Pair("WRONG1", "x"); !errors.Is(err, ErrBadCode) {
			t.Fatalf("guess %d: %v", i, err)
		}
	}
	if _, _, err := s.Pair(code, "x"); !errors.Is(err, ErrNoPendingCode) {
		t.Fatalf("code should be burned after %d wrong guesses, got %v", maxCodeTries, err)
	}
}

func TestNoPendingCode(t *testing.T) {
	s, _, _ := newStore(t)
	if _, _, err := s.Pair("ABCDEF", "x"); !errors.Is(err, ErrNoPendingCode) {
		t.Fatalf("err=%v", err)
	}
}

// The CLI (`lunch-tracker pair`/`revoke`) and the server are separate
// processes sharing auth.json.
func TestCrossProcessSharing(t *testing.T) {
	server, c, path := newStore(t)
	cli, err := Open(path, c.Now)
	if err != nil {
		t.Fatal(err)
	}
	code, _ := cli.NewPairingCode()
	token, dev, err := server.Pair(code, "phone")
	if err != nil {
		t.Fatalf("server should see the CLI's code: %v", err)
	}
	if err := cli.Revoke(dev.ID); err != nil {
		t.Fatalf("CLI should see the server's device: %v", err)
	}
	// Ensure a distinct mtime on coarse filesystems before re-verifying.
	future := time.Now().Add(2 * time.Second)
	_ = os.Chtimes(path, future, future)
	if _, ok := server.Verify(token); ok {
		t.Error("server must pick up a revoke made by the CLI")
	}
}

func TestCodeAlphabet(t *testing.T) {
	for i := 0; i < 200; i++ {
		c, err := randomCode()
		if err != nil {
			t.Fatal(err)
		}
		if strings.ContainsAny(c, "01OIL") {
			t.Fatalf("ambiguous character in %q", c)
		}
	}
}
