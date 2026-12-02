package state

import (
	"testing"
	"time"

	"github.com/fahimimam/lunch-tracker/contract"
)

func dhaka(t *testing.T) *time.Location {
	t.Helper()
	loc, err := time.LoadLocation("Asia/Dhaka")
	if err != nil {
		t.Skipf("Asia/Dhaka unavailable: %v", err)
	}
	return loc
}

// Reference week: Sun 2026-08-09 .. Sat 2026-08-15.
func at(loc *time.Location, day, h, m int) time.Time {
	return time.Date(2026, 8, day, h, m, 0, 0, loc)
}

func one(r Record) map[string]Record { return map[string]Record{r.Date: r} }

func TestWeekendPolicy(t *testing.T) {
	for day, want := range map[int]bool{9: false, 10: false, 13: false, 14: true, 15: true} {
		s := Compute(nil, at(time.UTC, day, 10, 0))
		if s.Weekend != want {
			t.Errorf("Aug %d weekend = %v, want %v", day, s.Weekend, want)
		}
		if want && s.Status != contract.StatusWeekend {
			t.Errorf("Aug %d status = %s, want Weekend", day, s.Status)
		}
	}
}

// Regression: Sunday is a Pathao workday.
func TestSundayNotWeekend(t *testing.T) {
	if s := Compute(nil, at(time.UTC, 16, 10, 0)); s.Weekend || s.Status != contract.StatusNotClockedIn {
		t.Fatalf("Sunday: weekend=%v status=%s", s.Weekend, s.Status)
	}
}

// Regression: on a UTC VPS, 01:00 Dhaka Sunday is still Saturday in UTC.
// The date must follow the location of now.
func TestDateFollowsLocationOfNow(t *testing.T) {
	loc := dhaka(t)
	s := Compute(nil, at(loc, 9, 1, 0))
	if s.Date != "2026-08-09" || s.Weekend {
		t.Fatalf("got date=%s weekend=%v, want 2026-08-09 workday", s.Date, s.Weekend)
	}
}

func TestComputeVariants(t *testing.T) {
	loc := dhaka(t)
	const d = "2026-08-12" // Wednesday
	cases := []struct {
		name       string
		rec        *Record
		now        time.Time
		wantStatus string
		wantElig   bool
	}{
		{"no record", nil, at(loc, 12, 9, 0), contract.StatusNotClockedIn, false},
		{"leave wins over clock-in", &Record{Date: d, ClockIn: "9:00:00 AM", Leave: true}, at(loc, 12, 12, 0), contract.StatusOnLeave, false},
		{"counting down", &Record{Date: d, ClockIn: "9:30:00 AM"}, at(loc, 12, 12, 0), contract.StatusClockedIn, false},
		{"exactly at threshold", &Record{Date: d, ClockIn: "9:30:00 AM"}, at(loc, 12, 16, 15), contract.StatusEligible, true},
		{"after threshold", &Record{Date: d, ClockIn: "9:30:00 AM"}, at(loc, 12, 17, 0), contract.StatusEligible, true},
		{"malformed clock-in", &Record{Date: d, ClockIn: "garbage"}, at(loc, 12, 12, 0), contract.StatusNotClockedIn, false},
		{"stale future clock-in ignored", &Record{Date: d, ClockIn: "1:15:08 PM"}, at(loc, 12, 11, 0), contract.StatusNotClockedIn, false},
		{"within future slack accepted", &Record{Date: d, ClockIn: "11:10:00 AM"}, at(loc, 12, 11, 0), contract.StatusClockedIn, false},
		{"empty clock-in (leave cleared)", &Record{Date: d}, at(loc, 12, 11, 0), contract.StatusNotClockedIn, false},
		{"past-day record not consulted", &Record{Date: "2026-08-10", ClockIn: "5:30:00 PM"}, at(loc, 12, 11, 0), contract.StatusNotClockedIn, false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			recs := map[string]Record{}
			if c.rec != nil {
				recs = one(*c.rec)
			}
			s := Compute(recs, c.now)
			if s.Status != c.wantStatus || s.Eligible != c.wantElig {
				t.Errorf("status=%s eligible=%v msg=%q; want %s/%v", s.Status, s.Eligible, s.Message, c.wantStatus, c.wantElig)
			}
		})
	}
}

func TestClockedInFields(t *testing.T) {
	loc := dhaka(t)
	s := Compute(one(Record{Date: "2026-08-12", ClockIn: "9:31:02 AM", Source: "auto"}), at(loc, 12, 10, 0))
	if s.Target != "4:16:02 PM" {
		t.Errorf("target = %q, want 4:16:02 PM", s.Target)
	}
	if want := time.Date(2026, 8, 12, 16, 16, 2, 0, loc).UnixMilli(); s.TargetMS != want {
		t.Errorf("targetMs = %d, want %d", s.TargetMS, want)
	}
	if s.Source != "auto" || s.Message != "06:16:02 until lunch eligibility" {
		t.Errorf("source=%q message=%q", s.Source, s.Message)
	}
	// Legacy records without a source are reported as hrms.
	if s := Compute(one(Record{Date: "2026-08-12", ClockIn: "9:31:02 AM"}), at(loc, 12, 10, 0)); s.Source != "hrms" {
		t.Errorf("legacy source = %q, want hrms", s.Source)
	}
}

func TestClockedOutVerdicts(t *testing.T) {
	loc := dhaka(t)
	cases := []struct {
		out, msg string
		elig     bool
		workedMS int64
	}{
		{"5:15:00 PM", "Eligible for lunch (Worked 7 hours, 45 mins)", true, (7*3600 + 45*60) * 1000},
		{"4:15:00 PM", "Eligible for lunch (Worked 6 hours, 45 mins)", true, (6*3600 + 45*60) * 1000},
		{"1:35:00 PM", "Not eligible (Worked 4 hours, 5 mins)", false, (4*3600 + 5*60) * 1000},
		{"10:30:00 AM", "Not eligible (Worked 1 hour, 0 mins)", false, 3600 * 1000},
	}
	for _, c := range cases {
		// "now" hours after clock-out: worked time must stay frozen.
		s := Compute(one(Record{Date: "2026-08-12", ClockIn: "9:30:00 AM", ClockOut: c.out}), at(loc, 12, 23, 0))
		if s.Status != contract.StatusClockedOut || s.Eligible != c.elig || s.Message != c.msg || s.WorkedMS != c.workedMS {
			t.Errorf("out=%s: status=%s elig=%v msg=%q worked=%d", c.out, s.Status, s.Eligible, s.Message, s.WorkedMS)
		}
	}
}

func TestMalformedClockOutKeepsClockIn(t *testing.T) {
	s := Compute(one(Record{Date: "2026-08-12", ClockIn: "9:30:00 AM", ClockOut: "nope"}), at(time.UTC, 12, 12, 0))
	if s.Status != contract.StatusClockedIn || s.ClockIn != "9:30:00 AM" || s.Target == "" {
		t.Errorf("got status=%s clockIn=%q target=%q", s.Status, s.ClockIn, s.Target)
	}
}

func TestParseClockAt(t *testing.T) {
	day := at(time.UTC, 12, 0, 0)
	for _, in := range []string{"9:31:02 AM", "09:31:02 AM", " 9:31:02 am "} {
		got, err := ParseClockAt(in, day)
		if err != nil || got.Hour() != 9 || got.Minute() != 31 || got.Day() != 12 {
			t.Errorf("ParseClockAt(%q) = %v, %v", in, got, err)
		}
	}
	for _, in := range []string{"", "9:31 AM", "21:31:02", "13:00:00 PM"} {
		if _, err := ParseClockAt(in, day); err == nil {
			t.Errorf("ParseClockAt(%q) should fail", in)
		}
	}
}

func TestTargetExitUsesRecordDate(t *testing.T) {
	if got := TargetExit(Record{Date: "2026-08-10", ClockIn: "9:00:00 AM"}, time.UTC); got != "3:45:00 PM" {
		t.Errorf("TargetExit = %q", got)
	}
	if got := TargetExit(Record{Date: "2026-08-10"}, time.UTC); got != "" {
		t.Errorf("TargetExit without clock-in = %q, want empty", got)
	}
}

func TestWorkweekStartAndPrune(t *testing.T) {
	for i := 0; i < 7; i++ {
		if got := WorkweekStart(at(time.UTC, 9+i, 12, 0)); got != "2026-08-09" {
			t.Errorf("%v -> %s, want 2026-08-09", at(time.UTC, 9+i, 12, 0).Weekday(), got)
		}
	}
	recs := map[string]Record{
		"2026-08-06": {Date: "2026-08-06", ClockIn: "9:00:00 AM"},
		"2026-08-08": {Date: "2026-08-08", ClockIn: "9:00:00 AM"},
		"2026-08-09": {Date: "2026-08-09", ClockIn: "9:00:00 AM"},
		"2026-08-12": {Date: "2026-08-12", ClockIn: "9:00:00 AM"},
	}
	Prune(recs, at(time.UTC, 12, 12, 0))
	if len(recs) != 2 {
		t.Errorf("after prune: %v, want only Aug 9 and Aug 12", recs)
	}
}

func TestNormalizeLegacyPlaceholder(t *testing.T) {
	r := Record{Date: "2026-08-12", ClockIn: "12:00:00 AM", Leave: true}
	r.Normalize()
	if r.ClockIn != "" {
		t.Errorf("leave placeholder not cleared: %+v", r)
	}
	// Old "clear leave" rows used the placeholder too and would have
	// shown as Eligible from midnight.
	r = Record{Date: "2026-08-12", ClockIn: "12:00:00 AM"}
	r.Normalize()
	if !r.Empty() {
		t.Errorf("cleared-leave placeholder should normalise to empty: %+v", r)
	}
	// A record with a source is never touched.
	r = Record{Date: "2026-08-12", ClockIn: "12:00:00 AM", Source: "manual"}
	r.Normalize()
	if r.ClockIn == "" {
		t.Error("sourced record must not be normalised")
	}
}

func TestFormatters(t *testing.T) {
	if got := FormatHM(7*time.Hour + 5*time.Minute + 59*time.Second); got != "7h 05m" {
		t.Errorf("FormatHM = %q", got)
	}
	if got := FormatHM(-time.Hour); got != "0h 00m" {
		t.Errorf("FormatHM(negative) = %q", got)
	}
}
