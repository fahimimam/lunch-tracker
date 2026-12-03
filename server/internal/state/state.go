// Package state decides lunch eligibility. Compute turns the stored day
// records and a given "now" into the State that every client shows. The
// package never reads the clock and does no I/O, so it is easy to test.
package state

import (
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/fahimimam/lunch-tracker/contract"
)

// DateLayout is how a local calendar day is written in the API and on disk.
const DateLayout = "2006-01-02"

// ClockLayout matches how HRMS shows times ("9:31:02 AM"). The API uses it
// for clockIn and clockOut.
const ClockLayout = "3:04:05 PM"

// legacyLeavePlaceholder is the fake clock-in that old versions stored on
// leave days. Normalize clears it.
const legacyLeavePlaceholder = "12:00:00 AM"

// Policy holds the rules from contract/policy.json.
var Policy = contract.Load()

// Record is one persisted day.
type Record struct {
	Date     string `json:"date"`             // YYYY-MM-DD (local)
	ClockIn  string `json:"clockIn"`          // h:mm:ss AM/PM, "" when none
	ClockOut string `json:"clockOut"`         // h:mm:ss AM/PM, "" when none
	Source   string `json:"source,omitempty"` // hrms | manual | auto ("" = legacy, treated as hrms)
	SavedAt  int64  `json:"savedAt"`          // unix seconds of last write
	Leave    bool   `json:"leave"`            // day marked as leave
}

// Normalize fixes records written by old versions.
func (r *Record) Normalize() {
	if r.Leave && r.ClockIn == legacyLeavePlaceholder && r.Source == "" {
		r.ClockIn = ""
	}
	// Old versions also left the placeholder behind when leave was cleared.
	if !r.Leave && r.ClockIn == legacyLeavePlaceholder && r.ClockOut == "" && r.Source == "" {
		r.ClockIn = ""
	}
}

// Empty reports whether the record holds nothing worth keeping.
func (r Record) Empty() bool { return r.ClockIn == "" && !r.Leave }

// State is what GET {base}/v1/state returns. Clients depend on the field
// names: adding a field is safe, renaming one breaks them.
type State struct {
	Status     string `json:"status"`           // see contract/states.json
	Date       string `json:"date"`             // YYYY-MM-DD evaluated in local TZ
	ClockIn    string `json:"clockIn"`          // "" when not clocked in
	ClockOut   string `json:"clockOut"`         // "" when not clocked out
	Source     string `json:"source,omitempty"` // where today's clock-in came from
	Target     string `json:"targetExit"`       // clock-in + threshold, h:mm:ss AM/PM
	TargetMS   int64  `json:"targetMs"`         // unix ms of Target; 0 when no clock-in
	ClockOutMS int64  `json:"clockOutMs"`       // unix ms of clock-out; 0 when none
	WorkedMS   int64  `json:"workedMs"`         // clock-out minus clock-in; 0 until clocked out
	SavedAt    int64  `json:"savedAt"`          // unix seconds of today's record
	Eligible   bool   `json:"eligible"`
	Weekend    bool   `json:"weekend"`
	Leave      bool   `json:"leave"`
	Message    string `json:"message"`   // ready to show as-is
	UpdatedAt  int64  `json:"updatedAt"` // unix seconds when computed
	NowMS      int64  `json:"nowMs"`     // server time, so clients can correct their clock
}

// ParseClockAt parses "h:mm:ss AM/PM" as a time on the given day.
func ParseClockAt(s string, day time.Time) (time.Time, error) {
	s = strings.ToUpper(strings.TrimSpace(s))
	for _, layout := range []string{"3:04:05 PM", "03:04:05 PM"} {
		if t, err := time.ParseInLocation(layout, s, day.Location()); err == nil {
			return time.Date(day.Year(), day.Month(), day.Day(),
				t.Hour(), t.Minute(), t.Second(), 0, day.Location()), nil
		}
	}
	return time.Time{}, fmt.Errorf("unrecognised time format: %q (want h:mm:ss AM/PM)", s)
}

// ParseDate parses YYYY-MM-DD in loc.
func ParseDate(s string, loc *time.Location) (time.Time, error) {
	t, err := time.ParseInLocation(DateLayout, s, loc)
	if err != nil {
		return time.Time{}, errors.New("date must be YYYY-MM-DD")
	}
	return t, nil
}

// Compute works out today's State from the records at the instant now.
func Compute(records map[string]Record, now time.Time) State {
	date := now.Format(DateLayout)
	rec, ok := records[date]

	out := State{
		Date:      date,
		Message:   "Not clocked in yet today",
		UpdatedAt: now.Unix(),
		NowMS:     now.UnixMilli(),
	}
	if ok {
		out.SavedAt = rec.SavedAt
	}

	if Policy.IsOffDay(now) {
		out.Status = contract.StatusWeekend
		out.Weekend = true
		out.Message = "Off day — enjoy!"
		if ok {
			out.ClockIn, out.ClockOut, out.Leave, out.Source = rec.ClockIn, rec.ClockOut, rec.Leave, rec.Source
		}
		return out
	}

	if ok && rec.Leave {
		out.Status = contract.StatusOnLeave
		out.Leave = true
		out.Message = "Marked as on leave"
		return out
	}

	if !ok || rec.ClockIn == "" {
		out.Status = contract.StatusNotClockedIn
		return out
	}

	ci, err := ParseClockAt(rec.ClockIn, now)
	if err != nil {
		out.Status = contract.StatusNotClockedIn
		out.Message = "Stored clock-in is malformed: " + err.Error()
		return out
	}

	// Just after midnight HRMS can still show yesterday's clock-in. A
	// clock-in well ahead of now is that leftover, not a real one.
	if ci.After(now.Add(Policy.FutureSlack())) {
		out.Status = contract.StatusNotClockedIn
		out.Message = "Stored clock-in is in the future; ignoring"
		return out
	}

	threshold := Policy.Threshold()
	target := ci.Add(threshold)
	out.ClockIn = rec.ClockIn
	out.Source = sourceOrLegacy(rec.Source)
	out.Target = target.Format(ClockLayout)
	out.TargetMS = target.UnixMilli()

	if co := rec.ClockOut; co != "" {
		out.ClockOut = co
		coTime, perr := ParseClockAt(co, now)
		if perr != nil {
			out.Status = contract.StatusClockedIn
			out.Message = "Stored clock-out is malformed: " + perr.Error()
			return out
		}
		out.ClockOutMS = coTime.UnixMilli()
		worked := max(coTime.Sub(ci), 0)
		out.WorkedMS = worked.Milliseconds()
		out.Status = contract.StatusClockedOut
		if worked >= threshold {
			out.Eligible = true
			out.Message = "Eligible for lunch (Worked " + FormatWorkedHM(worked) + ")"
		} else {
			out.Message = "Not eligible (Worked " + FormatWorkedHM(worked) + ")"
		}
		return out
	}

	if now.Before(target) {
		rem := target.Sub(now)
		out.Status = contract.StatusClockedIn
		out.Message = fmt.Sprintf("%02d:%02d:%02d until lunch eligibility",
			int(rem/time.Hour), int(rem%time.Hour/time.Minute), int(rem%time.Minute/time.Second))
	} else {
		out.Status = contract.StatusEligible
		out.Eligible = true
		out.Message = "Eligible for lunch — step away!"
	}
	return out
}

// FormatWorkedHM renders d as "X hours, Y mins".
func FormatWorkedHM(d time.Duration) string {
	d = max(d, 0)
	total := int(d / time.Minute)
	h, m := total/60, total%60
	if h == 1 {
		return fmt.Sprintf("1 hour, %d mins", m)
	}
	return fmt.Sprintf("%d hours, %d mins", h, m)
}

// WorkweekStart returns the date of the latest Sunday on or before now.
// The workweek runs Sunday to Thursday.
func WorkweekStart(now time.Time) string {
	return now.AddDate(0, 0, -int(now.Weekday())).Format(DateLayout)
}

// Prune deletes records from before this week's Sunday.
func Prune(records map[string]Record, now time.Time) {
	boundary := WorkweekStart(now)
	for d := range records {
		if d < boundary {
			delete(records, d)
		}
	}
}

func sourceOrLegacy(s string) string {
	if s == "" {
		return contract.SourceHRMS
	}
	return s
}
