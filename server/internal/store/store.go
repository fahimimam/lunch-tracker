// Package store persists day records as a single JSON file, written
// atomically (temp file + fsync + rename) so a crash mid-write can never
// corrupt it. The clock is injected so retention is testable.
package store

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/fahimimam/lunch-tracker/server/internal/state"
)

// Store is a goroutine-safe map from YYYY-MM-DD to Record.
type Store struct {
	mu      sync.Mutex
	path    string
	now     func() time.Time
	records map[string]state.Record
}

// Open loads path (a missing or empty file yields an empty store).
func Open(path string, now func() time.Time) (*Store, error) {
	s := &Store{path: path, now: now, records: map[string]state.Record{}}
	b, err := os.ReadFile(path)
	switch {
	case errors.Is(err, os.ErrNotExist):
		return s, nil
	case err != nil:
		return nil, fmt.Errorf("read %s: %w", path, err)
	}
	if len(b) > 0 {
		if err := json.Unmarshal(b, &s.records); err != nil {
			return nil, fmt.Errorf("decode %s: %w", path, err)
		}
	}
	for d, r := range s.records {
		r.Normalize()
		if r.Date == "" {
			r.Date = d
		}
		if r.Empty() {
			delete(s.records, d)
			continue
		}
		s.records[d] = r
	}
	return s, nil
}

// Snapshot returns a copy of all records.
func (s *Store) Snapshot() map[string]state.Record {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make(map[string]state.Record, len(s.records))
	for k, v := range s.records {
		out[k] = v
	}
	return out
}

// Get returns the record for date.
func (s *Store) Get(date string) (state.Record, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	r, ok := s.records[date]
	return r, ok
}

// Update runs fn on the current record for date (zero Record with
// Date set if absent) under the store lock, then persists the result.
// If fn returns changed=false nothing is written. A resulting empty
// record (no clock-in, no leave) deletes the day.
func (s *Store) Update(date string, fn func(cur state.Record) (next state.Record, changed bool, err error)) (state.Record, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	cur, ok := s.records[date]
	if !ok {
		cur = state.Record{Date: date}
	}
	next, changed, err := fn(cur)
	if err != nil || !changed {
		return cur, false, err
	}
	next.Date = date
	next.SavedAt = s.now().Unix()

	prev := cloneMap(s.records)
	if next.Empty() {
		delete(s.records, date)
	} else {
		s.records[date] = next
	}
	state.Prune(s.records, s.now())
	if err := s.flushLocked(); err != nil {
		s.records = prev // keep memory consistent with disk
		return cur, false, err
	}
	return next, true, nil
}

// Delete removes a day. Missing days are not an error.
func (s *Store) Delete(date string) error {
	_, _, err := s.Update(date, func(state.Record) (state.Record, bool, error) {
		return state.Record{}, true, nil
	})
	return err
}

// Len returns the number of stored days.
func (s *Store) Len() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.records)
}

func (s *Store) flushLocked() error {
	buf, err := json.MarshalIndent(s.records, "", "  ")
	if err != nil {
		return fmt.Errorf("encode: %w", err)
	}
	return WriteFileAtomic(s.path, buf, 0o644)
}

// WriteFileAtomic writes data to path via a temp file in the same
// directory, fsyncs it, and renames it over the destination.
func WriteFileAtomic(path string, data []byte, perm os.FileMode) error {
	tmp, err := os.CreateTemp(filepath.Dir(path), filepath.Base(path)+".*.tmp")
	if err != nil {
		return fmt.Errorf("create temp: %w", err)
	}
	name := tmp.Name()
	fail := func(step string, err error) error {
		_ = tmp.Close()
		_ = os.Remove(name)
		return fmt.Errorf("%s: %w", step, err)
	}
	if err := tmp.Chmod(perm); err != nil {
		return fail("chmod temp", err)
	}
	if _, err := tmp.Write(data); err != nil {
		return fail("write temp", err)
	}
	if err := tmp.Sync(); err != nil {
		return fail("sync temp", err)
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(name)
		return fmt.Errorf("close temp: %w", err)
	}
	if err := os.Rename(name, path); err != nil {
		_ = os.Remove(name)
		return fmt.Errorf("rename: %w", err)
	}
	return nil
}

func cloneMap(m map[string]state.Record) map[string]state.Record {
	out := make(map[string]state.Record, len(m))
	for k, v := range m {
		out[k] = v
	}
	return out
}
