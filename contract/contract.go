// Package contract holds the policy and vocabulary shared by the Go
// server and the Chrome extension. The JSON files in this directory are
// the single source of truth; both implementations are tested against
// them so the two can never drift apart silently.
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

// Status values returned by the state engine. contract_test.go asserts
// that these match states.json exactly.
const (
	StatusNotClockedIn = "NotClockedIn"
	StatusClockedIn    = "ClockedIn"
	StatusEligible     = "Eligible"
	StatusClockedOut   = "ClockedOut"
	StatusOnLeave      = "OnLeave"
	StatusWeekend      = "Weekend"
)

// Source values, highest priority first. A lower-priority clock-in
// never overwrites a higher-priority one for the same day.
const (
	SourceHRMS   = "hrms"
	SourceManual = "manual"
	SourceAuto   = "auto"
)

// Load parses the embedded policy. It panics on malformed JSON because
// that can only be a build-time mistake caught by the tests.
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

// FutureSlack is the tolerance for clock-ins slightly ahead of now.
func (p Policy) FutureSlack() time.Duration {
	return time.Duration(p.FutureSlackMinutes) * time.Minute
}

// IsOffDay reports whether t falls on a configured weekend day.
func (p Policy) IsOffDay(t time.Time) bool {
	wd := int(t.Weekday())
	for _, d := range p.WeekendDays {
		if d == wd {
			return true
		}
	}
	return false
}
