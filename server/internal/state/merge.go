package state

import (
	"errors"
	"fmt"
	"time"

	"github.com/fahimimam/lunch-tracker/contract"
)

// Patch is a partial update to one day. Nil fields are left untouched.
type Patch struct {
	ClockIn  *string `json:"clockIn,omitempty"`
	ClockOut *string `json:"clockOut,omitempty"` // "" clears a clock-out
	Leave    *bool   `json:"leave,omitempty"`
	Source   string  `json:"source"` // required when ClockIn is set
}

// Errors returned by Apply / Validate. Handlers map them to 400.
var (
	ErrNoClockIn     = errors.New("cannot clock out without a clock-in for that day")
	ErrUnknownSource = errors.New("source must be one of hrms, manual, auto")
	ErrEmptyPatch    = errors.New("nothing to update: set clockIn, clockOut or leave")
	ErrFutureDate    = errors.New("cannot record a future date")
	ErrFutureClockIn = errors.New("clock-in is in the future; refusing a stale or fake record")
)

// Rank orders sources: hrms > manual > auto. Legacy "" ranks as hrms.
func Rank(source string) int {
	switch source {
	case contract.SourceHRMS, "":
		return 3
	case contract.SourceManual:
		return 2
	case contract.SourceAuto:
		return 1
	}
	return 0
}

// Validate checks a patch for date against now (local TZ of now).
// It rejects malformed times, unknown sources, future dates, and
// today's clock-ins more than the policy slack ahead of now.
func Validate(date string, p Patch, now time.Time) error {
	if p.ClockIn == nil && p.ClockOut == nil && p.Leave == nil {
		return ErrEmptyPatch
	}
	day, err := ParseDate(date, now.Location())
	if err != nil {
		return err
	}
	if date > now.Format(DateLayout) {
		return ErrFutureDate
	}
	if p.ClockIn != nil {
		if p.Source == "" || Rank(p.Source) == 0 {
			return ErrUnknownSource
		}
		ci, err := ParseClockAt(*p.ClockIn, day)
		if err != nil {
			return fmt.Errorf("clockIn: %w", err)
		}
		if ci.After(now.Add(Policy.FutureSlack())) {
			return ErrFutureClockIn
		}
	}
	if p.ClockOut != nil && *p.ClockOut != "" {
		if _, err := ParseClockAt(*p.ClockOut, day); err != nil {
			return fmt.Errorf("clockOut: %w", err)
		}
	}
	return nil
}

// Apply merges p into cur. It returns the resulting record and whether
// the patch was applied. A clock-in from a lower-ranked source than the
// stored one is ignored as a whole (applied=false, cur unchanged) so a
// stale auto/manual write can never clobber real HRMS data.
func Apply(cur Record, p Patch) (Record, bool, error) {
	next := cur
	if p.ClockIn != nil {
		if cur.ClockIn != "" && Rank(p.Source) < Rank(cur.Source) {
			return cur, false, nil
		}
		next.ClockIn = *p.ClockIn
		next.Source = p.Source
	}
	if p.ClockOut != nil {
		if *p.ClockOut != "" && next.ClockIn == "" {
			return cur, false, ErrNoClockIn
		}
		next.ClockOut = *p.ClockOut
	}
	if p.Leave != nil {
		next.Leave = *p.Leave
	}
	return next, true, nil
}
