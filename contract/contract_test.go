package contract

import (
	"slices"
	"testing"
	"time"
)

func TestVocabularyMatchesConstants(t *testing.T) {
	v := LoadVocabulary()
	wantStatuses := []string{StatusNotClockedIn, StatusClockedIn, StatusEligible, StatusClockedOut, StatusOnLeave, StatusWeekend}
	if !slices.Equal(v.Statuses, wantStatuses) {
		t.Errorf("states.json statuses = %v, Go constants = %v", v.Statuses, wantStatuses)
	}
	wantSources := []string{SourceHRMS, SourceManual, SourceAuto}
	if !slices.Equal(v.Sources, wantSources) {
		t.Errorf("states.json sources = %v, Go constants = %v", v.Sources, wantSources)
	}
}

func TestPolicyValues(t *testing.T) {
	p := Load()
	if p.Threshold() != 6*time.Hour+45*time.Minute {
		t.Errorf("threshold = %v, want 6h45m", p.Threshold())
	}
	if _, err := time.LoadLocation(p.DefaultTimezone); err != nil {
		t.Errorf("defaultTimezone %q not loadable: %v", p.DefaultTimezone, err)
	}
	// Pathao policy: Fri+Sat off, Sunday is a workday (regression guard).
	sun := time.Date(2026, 8, 9, 12, 0, 0, 0, time.UTC)
	for i, want := range []bool{false, false, false, false, false, true, true} {
		if got := p.IsOffDay(sun.AddDate(0, 0, i)); got != want {
			t.Errorf("IsOffDay(%v) = %v, want %v", sun.AddDate(0, 0, i).Weekday(), got, want)
		}
	}
}
