// Package auth implements device pairing for a single-owner server.
//
// Flow: the owner runs `lunch-tracker pair` on the server, which writes
// a short-lived one-time code to auth.json and prints it. A device posts
// that code to /api/v1/pair and receives a long random bearer token.
// Only SHA-256 hashes of codes and tokens are ever stored.
//
// The CLI and the running server are separate processes sharing
// auth.json; the server reloads it whenever the file's mtime changes.
package auth

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/fahimimam/lunch-tracker/server/internal/store"
)

const (
	codeAlphabet   = "ABCDEFGHJKMNPQRSTUVWXYZ23456789" // no 0/O/1/I/L
	codeLength     = 6
	CodeTTL        = 10 * time.Minute
	maxCodeTries   = 5 // wrong guesses before the pending code is burned
	tokenPrefix    = "lt_"
	tokenRandBytes = 32
)

// Errors surfaced to callers.
var (
	ErrNoPendingCode = errors.New("no pairing code is pending; run `lunch-tracker pair` on the server")
	ErrBadCode       = errors.New("pairing code is wrong or expired")
	ErrNotFound      = errors.New("no such device")
)

// Device is one paired client.
type Device struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	TokenHash string `json:"tokenHash"`
	CreatedAt int64  `json:"createdAt"`
}

type pending struct {
	CodeHash  string `json:"codeHash"`
	ExpiresAt int64  `json:"expiresAt"`
	Tries     int    `json:"tries"`
}

type fileData struct {
	Devices []Device `json:"devices"`
	Pending *pending `json:"pending,omitempty"`
}

// Store manages auth.json.
type Store struct {
	mu    sync.Mutex
	path  string
	now   func() time.Time
	data  fileData
	mtime time.Time
}

// Open loads (or lazily creates on first write) the auth file at path.
func Open(path string, now func() time.Time) (*Store, error) {
	s := &Store{path: path, now: now}
	if err := s.reloadLocked(true); err != nil {
		return nil, err
	}
	return s, nil
}

func (s *Store) reloadLocked(force bool) error {
	fi, err := os.Stat(s.path)
	if errors.Is(err, os.ErrNotExist) {
		s.data, s.mtime = fileData{}, time.Time{}
		return nil
	}
	if err != nil {
		return fmt.Errorf("stat %s: %w", s.path, err)
	}
	if !force && fi.ModTime().Equal(s.mtime) {
		return nil
	}
	b, err := os.ReadFile(s.path)
	if err != nil {
		return fmt.Errorf("read %s: %w", s.path, err)
	}
	var d fileData
	if len(b) > 0 {
		if err := json.Unmarshal(b, &d); err != nil {
			return fmt.Errorf("decode %s: %w", s.path, err)
		}
	}
	s.data, s.mtime = d, fi.ModTime()
	return nil
}

func (s *Store) saveLocked() error {
	b, err := json.MarshalIndent(s.data, "", "  ")
	if err != nil {
		return err
	}
	if err := store.WriteFileAtomic(s.path, b, 0o600); err != nil {
		return err
	}
	if fi, err := os.Stat(s.path); err == nil {
		s.mtime = fi.ModTime()
	}
	return nil
}

// NewPairingCode creates (replacing any previous) a one-time code and
// returns it in clear text for the owner to type into a device.
func (s *Store) NewPairingCode() (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.reloadLocked(true); err != nil {
		return "", err
	}
	code, err := randomCode()
	if err != nil {
		return "", err
	}
	s.data.Pending = &pending{
		CodeHash:  hash(code),
		ExpiresAt: s.now().Add(CodeTTL).Unix(),
	}
	return code, s.saveLocked()
}

// Pair consumes a valid code and returns a new bearer token for a
// device called name. Wrong guesses are counted; after maxCodeTries the
// code is burned.
func (s *Store) Pair(code, name string) (token string, dev Device, err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.reloadLocked(true); err != nil {
		return "", Device{}, err
	}
	p := s.data.Pending
	if p == nil {
		return "", Device{}, ErrNoPendingCode
	}
	if s.now().Unix() > p.ExpiresAt {
		s.data.Pending = nil
		_ = s.saveLocked()
		return "", Device{}, ErrBadCode
	}
	normalized := strings.ToUpper(strings.TrimSpace(code))
	if subtle.ConstantTimeCompare([]byte(hash(normalized)), []byte(p.CodeHash)) != 1 {
		p.Tries++
		if p.Tries >= maxCodeTries {
			s.data.Pending = nil
		}
		_ = s.saveLocked()
		return "", Device{}, ErrBadCode
	}

	token, err = randomToken()
	if err != nil {
		return "", Device{}, err
	}
	id, err := randomID()
	if err != nil {
		return "", Device{}, err
	}
	name = strings.TrimSpace(name)
	if name == "" {
		name = "device"
	}
	if len(name) > 64 {
		name = name[:64]
	}
	dev = Device{ID: id, Name: name, TokenHash: hash(token), CreatedAt: s.now().Unix()}
	s.data.Devices = append(s.data.Devices, dev)
	s.data.Pending = nil
	if err := s.saveLocked(); err != nil {
		return "", Device{}, err
	}
	return token, dev, nil
}

// Verify reports whether token belongs to a paired device. It compares
// against every stored hash in constant time.
func (s *Store) Verify(token string) (Device, bool) {
	if !strings.HasPrefix(token, tokenPrefix) {
		return Device{}, false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	_ = s.reloadLocked(false) // on error keep the last good copy
	h := []byte(hash(token))
	var found Device
	ok := false
	for _, d := range s.data.Devices {
		if subtle.ConstantTimeCompare(h, []byte(d.TokenHash)) == 1 {
			found, ok = d, true
		}
	}
	return found, ok
}

// Devices lists paired devices.
func (s *Store) Devices() ([]Device, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.reloadLocked(true); err != nil {
		return nil, err
	}
	return append([]Device(nil), s.data.Devices...), nil
}

// Revoke removes a device by ID.
func (s *Store) Revoke(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.reloadLocked(true); err != nil {
		return err
	}
	for i, d := range s.data.Devices {
		if d.ID == id {
			s.data.Devices = append(s.data.Devices[:i], s.data.Devices[i+1:]...)
			return s.saveLocked()
		}
	}
	return ErrNotFound
}

// RevokeToken removes the device that owns token (self-unpair).
func (s *Store) RevokeToken(token string) (Device, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.reloadLocked(true); err != nil {
		return Device{}, err
	}
	h := []byte(hash(token))
	for i, d := range s.data.Devices {
		if subtle.ConstantTimeCompare(h, []byte(d.TokenHash)) == 1 {
			s.data.Devices = append(s.data.Devices[:i], s.data.Devices[i+1:]...)
			return d, s.saveLocked()
		}
	}
	return Device{}, ErrNotFound
}

func hash(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

func randomCode() (string, error) {
	// Rejection sampling keeps every character equally likely.
	limit := byte(256 - 256%len(codeAlphabet))
	out := make([]byte, 0, codeLength)
	buf := make([]byte, 1)
	for len(out) < codeLength {
		if _, err := rand.Read(buf); err != nil {
			return "", err
		}
		if buf[0] < limit {
			out = append(out, codeAlphabet[int(buf[0])%len(codeAlphabet)])
		}
	}
	return string(out), nil
}

func randomToken() (string, error) {
	buf := make([]byte, tokenRandBytes)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return tokenPrefix + base64.RawURLEncoding.EncodeToString(buf), nil
}

func randomID() (string, error) {
	buf := make([]byte, 4)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return hex.EncodeToString(buf), nil
}
