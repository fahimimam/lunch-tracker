// Package contract holds the rules and names shared by the server and the
// extension. The JSON files here are the only place they are defined, and
// both sides are tested against them so they can't drift apart.
package contract

import (
	_ "embed"
	"encoding/json"
	"time"
)

//go:embed policy.json
var policyJSON []byte

//go:embed states.json
var statesJSON []byte

// Policy is the lunch-eligibility rule set.
type Policy struct {
	ThresholdMinutes   int    `json:"thresholdMinutes"`   // clock-in + this = eligible
	WeekendDays        []int  `json:"weekendDays"`        // time.Weekday values (0=Sun)
	DefaultTimezone    string `json:"defaultTimezone"`    // IANA name
	FutureSlackMinutes int    `json:"futureSlackMinutes"` // how far ahead of now a clock-in may be
}

// Vocabulary lists the canonical status and source strings.
type Vocabulary struct {
	Statuses []string `json:"statuses"`
	Sources  []string `json:"sources"`
}

// Status values. contract_test.go checks they match states.json.
const (
	StatusNotClockedIn = "NotClockedIn"
	StatusClockedIn    = "ClockedIn"
	StatusEligible     = "Eligible"
	StatusClockedOut   = "ClockedOut"
	StatusOnLeave      = "OnLeave"
	StatusWeekend      = "Weekend"
)

// Where a clock-in came from, highest priority first. A lower-priority
// clock-in never replaces a higher-priority one on the same day.
const (
	SourceHRMS   = "hrms"
	SourceManual = "manual"
	SourceAuto   = "auto"
)

// Load parses policy.json. Bad JSON panics: it is embedded at build time,
// so the tests catch it before it ships.
func Load() Policy {
	var p Policy
	if err := json.Unmarshal(policyJSON, &p); err != nil {
		panic("contract/policy.json: " + err.Error())
	}
	return p
}

// LoadVocabulary parses the embedded states.json.
func LoadVocabulary() Vocabulary {
	var v Vocabulary
	if err := json.Unmarshal(statesJSON, &v); err != nil {
		panic("contract/states.json: " + err.Error())
	}
	return v
}

// Threshold is the eligibility window as a duration.
func (p Policy) Threshold() time.Duration { return time.Duration(p.ThresholdMinutes) * time.Minute }

// FutureSlack is how far ahead of now a clock-in may be, to allow for
// clocks that disagree slightly.
func (p Policy) FutureSlack() time.Duration {
	return time.Duration(p.FutureSlackMinutes) * time.Minute
}

// IsOffDay reports whether t falls on a weekend day.
func (p Policy) IsOffDay(t time.Time) bool {
	wd := int(t.Weekday())
	for _, d := range p.WeekendDays {
		if d == wd {
			return true
		}
	}
	return false
}
