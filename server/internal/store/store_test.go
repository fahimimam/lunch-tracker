package store

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/fahimimam/lunch-tracker/server/internal/state"
)

// fakeClock is a settable clock for tests.
type fakeClock struct {
	mu sync.Mutex
	t  time.Time
}

func (c *fakeClock) Now() time.Time  { c.mu.Lock(); defer c.mu.Unlock(); return c.t }
func (c *fakeClock) Set(t time.Time) { c.mu.Lock(); c.t = t; c.mu.Unlock() }
func noon(day int) time.Time         { return time.Date(2026, 8, day, 12, 0, 0, 0, time.UTC) }
func set(clockIn string) func(state.Record) (state.Record, bool, error) {
	return func(r state.Record) (state.Record, bool, error) { r.ClockIn = clockIn; return r, true, nil }
}

func open(t *testing.T, clk *fakeClock) (*Store, string) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "data.json")
	s, err := Open(path, clk.Now)
	if err != nil {
		t.Fatal(err)
	}
	return s, path
}

func TestRetainsOnlyCurrentWorkweek(t *testing.T) {
	clk := &fakeClock{t: noon(6)} // Thursday of the previous week
	s, _ := open(t, clk)
	if _, _, err := s.Update("2026-08-06", set("9:00:00 AM")); err != nil {
		t.Fatal(err)
	}
	for _, d := range []int{9, 10, 11, 12, 13} {
		clk.Set(noon(d))
		date := noon(d).Format(state.DateLayout)
		if _, _, err := s.Update(date, set("9:00:00 AM")); err != nil {
			t.Fatal(err)
		}
	}
	snap := s.Snapshot()
	if _, ok := snap["2026-08-06"]; ok {
		t.Error("previous week's record survived")
	}
	if len(snap) != 5 {
		t.Errorf("want 5 records for Aug 9-13, got %d: %v", len(snap), snap)
	}
}

func TestSingleWriteKeepsRecord(t *testing.T) {
	s, _ := open(t, &fakeClock{t: noon(9)})
	if _, _, err := s.Update("2026-08-09", set("10:00:00 AM")); err != nil {
		t.Fatal(err)
	}
	if s.Len() != 1 {
		t.Errorf("want 1 record, got %d", s.Len())
	}
}

// The headline rollover: the first write of a new Sunday wipes last week.
func TestSundayRolloverFromDisk(t *testing.T) {
	path := filepath.Join(t.TempDir(), "data.json")
	seed := map[string]state.Record{}
	for _, d := range []string{"2026-08-02", "2026-08-03", "2026-08-04", "2026-08-05", "2026-08-06"} {
		seed[d] = state.Record{Date: d, ClockIn: "9:00:00 AM"}
	}
	b, _ := json.Marshal(seed)
	if err := os.WriteFile(path, b, 0o644); err != nil {
		t.Fatal(err)
	}
	s, err := Open(path, (&fakeClock{t: noon(9)}).Now)
	if err != nil {
		t.Fatal(err)
	}
	if s.Len() != 5 {
		t.Fatalf("seeded %d, want 5", s.Len())
	}
	if _, _, err := s.Update("2026-08-09", set("9:00:00 AM")); err != nil {
		t.Fatal(err)
	}
	if snap := s.Snapshot(); len(snap) != 1 || snap["2026-08-09"].ClockIn == "" {
		t.Errorf("after Sunday rollover want only 2026-08-09, got %v", snap)
	}
	// And it was persisted.
	s2, _ := Open(path, (&fakeClock{t: noon(9)}).Now)
	if s2.Len() != 1 {
		t.Errorf("reopened store has %d records, want 1", s2.Len())
	}
}

func TestUpdateUnchangedDoesNotWrite(t *testing.T) {
	s, path := open(t, &fakeClock{t: noon(10)})
	_, changed, err := s.Update("2026-08-10", func(r state.Record) (state.Record, bool, error) { return r, false, nil })
	if err != nil || changed {
		t.Fatalf("changed=%v err=%v", changed, err)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Error("no-op update must not create the file")
	}
}

func TestEmptyRecordIsDeleted(t *testing.T) {
	s, _ := open(t, &fakeClock{t: noon(10)})
	_, _, _ = s.Update("2026-08-10", func(r state.Record) (state.Record, bool, error) { r.Leave = true; return r, true, nil })
	_, _, _ = s.Update("2026-08-10", func(r state.Record) (state.Record, bool, error) { r.Leave = false; return r, true, nil })
	if s.Len() != 0 {
		t.Errorf("leave-only day cleared should be deleted, have %v", s.Snapshot())
	}
	_, _, _ = s.Update("2026-08-10", set("9:00:00 AM"))
	if err := s.Delete("2026-08-10"); err != nil || s.Len() != 0 {
		t.Errorf("Delete: err=%v len=%d", err, s.Len())
	}
}

func TestSavedAtUsesInjectedClock(t *testing.T) {
	clk := &fakeClock{t: noon(10)}
	s, _ := open(t, clk)
	rec, _, _ := s.Update("2026-08-10", set("9:00:00 AM"))
	if rec.SavedAt != noon(10).Unix() {
		t.Errorf("SavedAt = %d, want %d", rec.SavedAt, noon(10).Unix())
	}
}

func TestOpenNormalizesLegacyData(t *testing.T) {
	path := filepath.Join(t.TempDir(), "data.json")
	legacy := `{
	  "2026-08-10": {"date":"2026-08-10","clockIn":"12:00:00 AM","clockOut":"","savedAt":1,"leave":true},
	  "2026-08-11": {"date":"2026-08-11","clockIn":"12:00:00 AM","clockOut":"","savedAt":1,"leave":false},
	  "2026-08-12": {"date":"2026-08-12","clockIn":"9:30:00 AM","clockOut":"","savedAt":1,"leave":false}
	}`
	if err := os.WriteFile(path, []byte(legacy), 0o644); err != nil {
		t.Fatal(err)
	}
	s, err := Open(path, (&fakeClock{t: noon(12)}).Now)
	if err != nil {
		t.Fatal(err)
	}
	snap := s.Snapshot()
	if r := snap["2026-08-10"]; !r.Leave || r.ClockIn != "" {
		t.Errorf("leave row = %+v, want leave with empty clock-in", r)
	}
	if _, ok := snap["2026-08-11"]; ok {
		t.Error("placeholder-only row should be dropped")
	}
	if snap["2026-08-12"].ClockIn != "9:30:00 AM" {
		t.Error("real record must be kept")
	}
}

func TestOpenRejectsCorruptFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "data.json")
	_ = os.WriteFile(path, []byte("{not json"), 0o644)
	if _, err := Open(path, time.Now); err == nil {
		t.Fatal("corrupt data.json must be an error, not silently emptied")
	}
}

func TestConcurrentUpdates(t *testing.T) {
	s, _ := open(t, &fakeClock{t: noon(12)})
	var wg sync.WaitGroup
	for i := 0; i < 20; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			_, _, _ = s.Update("2026-08-12", func(r state.Record) (state.Record, bool, error) {
				r.ClockIn = "9:00:00 AM"
				r.Leave = i%2 == 0
				return r, true, nil
			})
		}(i)
	}
	wg.Wait()
	if s.Len() != 1 {
		t.Errorf("want 1 record, got %d", s.Len())
	}
}
