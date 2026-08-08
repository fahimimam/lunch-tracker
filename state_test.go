package main

import (
	"testing"
	"time"
)

// Verify computeState for today (Sun Aug 9): should NOT be Weekend,
// should be NotClockedIn when no record exists.
func TestSundayNotWeekend(t *testing.T) {
	sunday := time.Date(2026, 8, 9, 10, 0, 0, 0, time.UTC)
	if isPathaoWeekend(sunday) {
		t.Error("Aug 9 2026 is Sunday and should NOT be weekend")
	}

	s := computeState(map[string]ClockIn{}, sunday)
	if s.Status != "NotClockedIn" {
		t.Errorf("expected NotClockedIn, got %s", s.Status)
	}
	if s.Weekend {
		t.Error("Sunday.Weekend should be false")
	}
	if s.Message != "Not clocked in yet today" {
		t.Errorf("expected 'Not clocked in yet today', got %q", s.Message)
	}
}

// Sanity check: Fri (Aug 14) and Sat (Aug 15) ARE weekend.
func TestFriSatWeekend(t *testing.T) {
	friday := time.Date(2026, 8, 14, 10, 0, 0, 0, time.UTC)
	saturday := time.Date(2026, 8, 15, 10, 0, 0, 0, time.UTC)
	if !isPathaoWeekend(friday) {
		t.Error("Aug 14 is Friday, should be weekend")
	}
	if !isPathaoWeekend(saturday) {
		t.Error("Aug 15 is Saturday, should be weekend")
	}
	if isPathaoWeekend(sunday2026()) {
		t.Error("Aug 16 is Sunday, should NOT be weekend")
	}
}

func sunday2026() time.Time {
	return time.Date(2026, 8, 16, 10, 0, 0, 0, time.UTC)
}

// Verify the TZ rollover bug is fixed: a moment that's Friday Aug 8 in
// UTC but Saturday Aug 9 in Asia/Dhaka should be classified as a
// workday (Sunday-as-workday rule) and date as Aug 9.
//
// The test runs against time.Local == Asia/Dhaka to mimic the
// production setup.
func TestDateRolloverAcrossTimezones(t *testing.T) {
	// Save and restore time.Local so the test doesn't pollute other tests.
	originalLocal := time.Local
	defer func() { time.Local = originalLocal }()

	dhaka, err := time.LoadLocation("Asia/Dhaka")
	if err != nil {
		t.Skipf("Asia/Dhaka unavailable on this system: %v", err)
	}
	time.Local = dhaka

	// Pick a moment near midnight UTC on Aug 8. In UTC this is still
	// Aug 8 (Friday, weekend). In Asia/Dhaka (UTC+6) this is Aug 9
	// (Sunday, workday). Build the moment in Dhaka directly so
	// time.Format uses the right location.
	dhakaMoment := time.Date(2026, 8, 9, 1, 0, 0, 0, dhaka)

	s := computeState(map[string]ClockIn{}, dhakaMoment)

	if s.Date != "2026-08-09" {
		t.Errorf("expected date 2026-08-09 (Asia/Dhaka), got %s", s.Date)
	}
	if s.Weekend {
		t.Errorf("Aug 9 in Asia/Dhaka should NOT be weekend, got weekend=true (date=%s)", s.Date)
	}
	if s.Status != "NotClockedIn" {
		t.Errorf("expected NotClockedIn, got %s (date=%s)", s.Status, s.Date)
	}
}

// Verify resolveLocalTZ picks Asia/Dhaka when LUNCH_TZ is unset.
func TestResolveLocalTZDefault(t *testing.T) {
	t.Setenv("LUNCH_TZ", "")
	loc := resolveLocalTZ()
	if loc == time.UTC {
		t.Error("resolveLocalTZ should not return UTC when Asia/Dhaka is available")
	}
	dhaka, err := time.LoadLocation("Asia/Dhaka")
	if err != nil {
		t.Skip("Asia/Dhaka not loadable; skipping default test")
	}
	if loc.String() != dhaka.String() {
		t.Errorf("expected Asia/Dhaka, got %s", loc.String())
	}
}

// Verify LUNCH_TZ override works.
func TestResolveLocalTZOverride(t *testing.T) {
	t.Setenv("LUNCH_TZ", "America/New_York")
	loc := resolveLocalTZ()
	if loc.String() != "America/New_York" {
		t.Errorf("expected America/New_York, got %s", loc.String())
	}
}

// Verify that calling computeState with time.Now() under a fixed
// Asia/Dhaka time.Local produces the BD-local date. This mirrors the
// production hot path.
func TestProductionHotPath(t *testing.T) {
	originalLocal := time.Local
	defer func() { time.Local = originalLocal }()

	dhaka, err := time.LoadLocation("Asia/Dhaka")
	if err != nil {
		t.Skipf("Asia/Dhaka unavailable: %v", err)
	}
	time.Local = dhaka

	// Simulate a moment near midnight UTC on Aug 8. time.Now() under
	// Asia/Dhaka would return a time with dhaka location; we mimic
	// that by constructing the time in dhaka.
	dhakaNow := time.Date(2026, 8, 9, 1, 0, 0, 0, dhaka)

	s := computeState(map[string]ClockIn{}, dhakaNow)
	if s.Date != "2026-08-09" {
		t.Errorf("BD hot path: expected 2026-08-09, got %s", s.Date)
	}
}

// Verify that computeState correctly transitions out of OnLeave when
// the stored record has Leave=false. Regression test for the bug
// where handleLeave ignored the body's "leave" field and always
// stored Leave=true.
func TestOnLeaveTransition(t *testing.T) {
	wednesday := time.Date(2026, 8, 12, 10, 0, 0, 0, time.UTC)
	date := wednesday.Format("2006-01-02")

	withLeave := map[string]ClockIn{
		date: {Date: date, ClockIn: "12:00:00 AM", Leave: true},
	}
	withoutLeave := map[string]ClockIn{
		date: {Date: date, ClockIn: "12:00:00 AM", Leave: false},
	}

	if s := computeState(withLeave, wednesday); s.Status != "OnLeave" {
		t.Errorf("with Leave=true: expected OnLeave, got %s", s.Status)
	}
	if s := computeState(withoutLeave, wednesday); s.Status == "OnLeave" {
		t.Errorf("with Leave=false: still OnLeave (regression): %+v", s)
	}
}
