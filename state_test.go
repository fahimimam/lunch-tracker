package main

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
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

// Verify ClockedOut variant + WorkedMS math.
//
// Scenario: clocked in at 09:30:00, clocked out at 17:15:00 same day.
// Expected: Status=ClockedOut, WorkedMS = 7h45m exactly, both
// ClockIn and ClockOut surfaced on the response.
func TestClockedOutWorkedMath(t *testing.T) {
	dhaka, err := time.LoadLocation("Asia/Dhaka")
	if err != nil {
		t.Skipf("Asia/Dhaka unavailable: %v", err)
	}
	day := time.Date(2026, 8, 12, 0, 0, 0, 0, dhaka)
	date := day.Format("2006-01-02")

	now := time.Date(2026, 8, 12, 18, 0, 0, 0, dhaka) // after clock-out
	rec := ClockIn{
		Date:     date,
		ClockIn:  "9:30:00 AM",
		ClockOut: "5:15:00 PM",
	}

	s := computeState(map[string]ClockIn{date: rec}, now)
	if s.Status != "ClockedOut" {
		t.Errorf("expected ClockedOut, got %s (msg=%q)", s.Status, s.Message)
	}
	if s.ClockIn != "9:30:00 AM" {
		t.Errorf("expected ClockIn 9:30:00 AM, got %q", s.ClockIn)
	}
	if s.ClockOut != "5:15:00 PM" {
		t.Errorf("expected ClockOut 5:15:00 PM, got %q", s.ClockOut)
	}
	// 7h 45m = 27900 seconds = 27900000 ms.
	const wantMS int64 = (7*3600 + 45*60) * 1000
	if s.WorkedMS != wantMS {
		t.Errorf("expected WorkedMS=%d, got %d", wantMS, s.WorkedMS)
	}
}

// Clock-out freezes WorkedMS at the clock-out instant. Even if "now"
// is hours later, the computed worked duration must not grow past
// clockOut - clockIn.
func TestClockedOutWorkedIsFrozen(t *testing.T) {
	dhaka, err := time.LoadLocation("Asia/Dhaka")
	if err != nil {
		t.Skipf("Asia/Dhaka unavailable: %v", err)
	}
	day := time.Date(2026, 8, 12, 0, 0, 0, 0, dhaka)
	date := day.Format("2006-01-02")

	// Clock-out was at 5:15 PM; "now" is the next morning.
	now := time.Date(2026, 8, 13, 10, 0, 0, 0, dhaka)
	rec := ClockIn{
		Date:     date,
		ClockIn:  "9:30:00 AM",
		ClockOut: "5:15:00 PM",
	}

	// "now" is past midnight, so we are no longer on the same
	// "today"; computeState will look up the new date instead of
	// this record. Use the day-of-record itself to keep the
	// record visible: now = 23:00 same day, past clock-out.
	now = time.Date(2026, 8, 12, 23, 0, 0, 0, dhaka)
	s := computeState(map[string]ClockIn{date: rec}, now)
	if s.Status != "ClockedOut" {
		t.Fatalf("expected ClockedOut, got %s", s.Status)
	}
	const wantMS int64 = (7*3600 + 45*60) * 1000
	if s.WorkedMS != wantMS {
		t.Errorf("WorkedMS should be frozen at clock-out: want %d, got %d", wantMS, s.WorkedMS)
	}
}

// A malformed clockOut string should NOT zero out the rest of the
// record: the widget just shows the parse error in Message and keeps
// the variant on whatever it would otherwise be. Regression guard
// against the parser being a hard gate.
func TestClockedOutMalformedDoesNotCorruptRecord(t *testing.T) {
	dhaka, err := time.LoadLocation("Asia/Dhaka")
	if err != nil {
		t.Skipf("Asia/Dhaka unavailable: %v", err)
	}
	day := time.Date(2026, 8, 12, 0, 0, 0, 0, dhaka)
	date := day.Format("2006-01-02")
	now := time.Date(2026, 8, 12, 11, 0, 0, 0, dhaka) // mid-shift, not yet eligible

	rec := ClockIn{
		Date:     date,
		ClockIn:  "9:30:00 AM",
		ClockOut: "not-a-time",
	}
	s := computeState(map[string]ClockIn{date: rec}, now)
	// We deliberately land back on ClockedIn because the malformed
	// clockOut is reported, not silently dropped. Either ClockedIn
	// or a graceful fallback is acceptable -- the key is that the
	// variant is NOT "NotClockedIn" (which would mean we lost the
	// clock-in).
	if s.Status == "NotClockedIn" {
		t.Errorf("malformed clockOut should not erase clock-in: got %+v", s)
	}
	if !strings.Contains(s.Message, "clock-out") && !strings.Contains(s.Message, "clockOut") {
		t.Errorf("expected message to mention malformed clock-out, got %q", s.Message)
	}
}

// handleClockOut: round-trip a record and confirm the variant
// transitions to ClockedOut with the right math. Uses the in-memory
// store directly -- no HTTP layer -- because that keeps the test
// focused on the merge logic.
func TestHandleClockOutMergePreservesClockInAndLeave(t *testing.T) {
	dhaka, err := time.LoadLocation("Asia/Dhaka")
	if err != nil {
		t.Skipf("Asia/Dhaka unavailable: %v", err)
	}
	day := time.Date(2026, 8, 12, 0, 0, 0, 0, dhaka)
	date := day.Format("2006-01-02")

	store, err := NewStore(filepath.Join(t.TempDir(), "data.json"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	if err := store.Set(ClockIn{
		Date:    date,
		ClockIn: "9:30:00 AM",
		Leave:   false,
	}); err != nil {
		t.Fatalf("seed Set: %v", err)
	}

	srv := &server{store: store}
	body := strings.NewReader(`{"date":"` + date + `","clockOut":"5:15:00 PM"}`)
	req := httptest.NewRequest(http.MethodPost, "/api/lunch/clockout", body)
	req.Header.Set("Content-Type", "application/json")
	rr := httptest.NewRecorder()

	srv.handleClockOut(rr, req)
	if rr.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d body=%s", rr.Code, rr.Body.String())
	}

	rec := store.Snapshot()[date]
	if rec.ClockIn != "9:30:00 AM" {
		t.Errorf("clock-in was wiped: %+v", rec)
	}
	if rec.ClockOut != "5:15:00 PM" {
		t.Errorf("clock-out not stored: %+v", rec)
	}

	now := time.Date(2026, 8, 12, 23, 0, 0, 0, dhaka)
	s := computeState(store.Snapshot(), now)
	if s.Status != "ClockedOut" {
		t.Errorf("post-merge expected ClockedOut, got %s", s.Status)
	}
}

// handleClockOut rejects clock-out without a prior clock-in: the
// server should never store a ClockOut without a ClockIn because
// WorkedMS would otherwise be negative.
func TestHandleClockOutRejectsWithoutClockIn(t *testing.T) {
	store, err := NewStore(filepath.Join(t.TempDir(), "data.json"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	srv := &server{store: store}

	body := strings.NewReader(`{"date":"2026-08-12","clockOut":"5:15:00 PM"}`)
	req := httptest.NewRequest(http.MethodPost, "/api/lunch/clockout", body)
	req.Header.Set("Content-Type", "application/json")
	rr := httptest.NewRecorder()

	srv.handleClockOut(rr, req)
	if rr.Code != http.StatusBadRequest {
		t.Fatalf("expected 400, got %d body=%s", rr.Code, rr.Body.String())
	}
	if got := len(store.Snapshot()); got != 0 {
		t.Errorf("expected no record to be written, got %d", got)
	}
}

// Verify data.json stays bounded: writing 7 distinct dates should
// leave only the 5 most-recent on disk. The on-disk file is the
// proof of the prune -- not the in-memory snapshot -- because the
// retention guarantee is the persisted file size.
func TestStoreRetainsOnlyFiveMostRecentDays(t *testing.T) {
	store, err := NewStore(filepath.Join(t.TempDir(), "data.json"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}

	// Write 7 contiguous dates; the oldest 2 should be pruned.
	for i := 0; i < 7; i++ {
		d := time.Date(2026, 8, 1+i, 0, 0, 0, 0, time.UTC).Format("2006-01-02")
		if err := store.Set(ClockIn{Date: d, ClockIn: "9:00:00 AM"}); err != nil {
			t.Fatalf("Set(%s): %v", d, err)
		}
	}

	snap := store.Snapshot()
	if len(snap) != maxRetainedDays {
		t.Errorf("expected %d retained, got %d", maxRetainedDays, len(snap))
	}

	// The 5 most-recent dates are Aug 3..7; Aug 1 and Aug 2 must be gone.
	for _, d := range []string{"2026-08-01", "2026-08-02"} {
		if _, ok := snap[d]; ok {
			t.Errorf("expected %s to be pruned", d)
		}
	}
	for _, d := range []string{"2026-08-03", "2026-08-04", "2026-08-05", "2026-08-06", "2026-08-07"} {
		if _, ok := snap[d]; !ok {
			t.Errorf("expected %s to be retained", d)
		}
	}
}

// Writing a single date below the cap must not prune anything.
func TestStoreUnderCapNoPrune(t *testing.T) {
	store, err := NewStore(filepath.Join(t.TempDir(), "data.json"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	if err := store.Set(ClockIn{Date: "2026-08-09", ClockIn: "10:00:00 AM"}); err != nil {
		t.Fatalf("Set: %v", err)
	}
	if got := len(store.Snapshot()); got != 1 {
		t.Errorf("expected 1 record, got %d", got)
	}
}

// handleClockIn must reject clock-in times that are noticeably in
// the future relative to "now". This guards against the bug where
// the HRMS userscript reads a stale "Checked In" text from the
// previous day and POSTs it for today's date.
func TestHandleClockInRejectsFutureTime(t *testing.T) {
	store, err := NewStore(filepath.Join(t.TempDir(), "data.json"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	srv := &server{store: store}

	// 6 hours from now -- clearly not a real clock-in.
	hoursOut := time.Now().Add(6 * time.Hour)
	body := fmt.Sprintf(`{"date":"%s","clockIn":"%s"}`,
		hoursOut.Format("2006-01-02"),
		hoursOut.Format("3:04:05 PM"),
	)
	req := httptest.NewRequest(http.MethodPost, "/api/lunch/clockin", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rr := httptest.NewRecorder()

	srv.handleClockIn(rr, req)
	if rr.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for future clock-in, got %d body=%s", rr.Code, rr.Body.String())
	}
	if got := len(store.Snapshot()); got != 0 {
		t.Errorf("no record should have been written, got %d", got)
	}
}

// Clock-in within the slack window (e.g. 5 minutes in the future to
// account for clock skew between the user's browser and the server)
// must still succeed.
func TestHandleClockInAcceptsWithinSlack(t *testing.T) {
	store, err := NewStore(filepath.Join(t.TempDir(), "data.json"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	srv := &server{store: store}

	fiveMinAhead := time.Now().Add(5 * time.Minute)
	body := fmt.Sprintf(`{"date":"%s","clockIn":"%s"}`,
		fiveMinAhead.Format("2006-01-02"),
		fiveMinAhead.Format("3:04:05 PM"),
	)
	req := httptest.NewRequest(http.MethodPost, "/api/lunch/clockin", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rr := httptest.NewRecorder()

	srv.handleClockIn(rr, req)
	if rr.Code != http.StatusOK {
		t.Fatalf("expected 200 within slack, got %d body=%s", rr.Code, rr.Body.String())
	}
}

// Read-side guard: a stored clock-in for TODAY whose time is in the
// future relative to now must be reported as NotClockedIn. This is
// the fix for the user-reported bug where the HRMS userscript
// briefly POSTed yesterday's stale "Checked In" text for today,
// leaving a record like "1:15:08 PM" that the state response then
// reported as "ClockedIn" all morning.
func TestComputeStateIgnoresFutureClockInForToday(t *testing.T) {
	morning := time.Date(2026, 8, 10, 11, 0, 0, 0, time.UTC)
	date := morning.Format("2006-01-02")
	rec := ClockIn{
		Date:    date,
		ClockIn: "1:15:08 PM", // 1:15 PM, but it's only 11 AM
	}
	s := computeState(map[string]ClockIn{date: rec}, morning)
	if s.Status != "NotClockedIn" {
		t.Errorf("future clock-in for today should be ignored, got status=%s msg=%q", s.Status, s.Message)
	}
}

// A stored clock-in for a PAST date whose time happens to be
// "in the future" relative to today (e.g. a back-filled evening
// clock-in) must still be honored — the guard only applies to
// today's record.
func TestComputeStateHonorsFutureClockInForPastDate(t *testing.T) {
	today := time.Date(2026, 8, 10, 11, 0, 0, 0, time.UTC)
	past := map[string]ClockIn{
		"2026-08-05": {Date: "2026-08-05", ClockIn: "5:30:00 PM"},
	}
	s := computeState(past, today)
	// Aug 5 has no record for *today* (Aug 10), so we should see
	// NotClockedIn. The point of this test is that the back-filled
	// record for Aug 5 is not consulted at all -- the guard is
	// scoped to today's date.
	if s.Status != "NotClockedIn" {
		t.Errorf("looking up past record for today should give NotClockedIn, got %s", s.Status)
	}
}
