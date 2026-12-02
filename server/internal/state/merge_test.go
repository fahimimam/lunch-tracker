package state

import (
	"errors"
	"testing"
	"time"
)

func ptr[T any](v T) *T { return &v }

func TestApplySourcePriority(t *testing.T) {
	cases := []struct {
		stored, incoming string
		wantApplied      bool
	}{
		{"hrms", "auto", false},
		{"hrms", "manual", false},
		{"hrms", "hrms", true}, // HRMS may correct itself
		{"", "manual", false},  // legacy rows rank as hrms
		{"manual", "auto", false},
		{"manual", "hrms", true},
		{"auto", "manual", true},
		{"auto", "hrms", true},
		{"auto", "auto", true},
	}
	for _, c := range cases {
		cur := Record{Date: "2026-08-12", ClockIn: "9:00:00 AM", Source: c.stored}
		next, applied, err := Apply(cur, Patch{ClockIn: ptr("9:42:00 AM"), Source: c.incoming})
		if err != nil {
			t.Fatalf("%s<-%s: %v", c.stored, c.incoming, err)
		}
		if applied != c.wantApplied {
			t.Errorf("%s<-%s: applied=%v want %v", c.stored, c.incoming, applied, c.wantApplied)
		}
		if !applied && next != cur {
			t.Errorf("%s<-%s: rejected patch must leave record unchanged, got %+v", c.stored, c.incoming, next)
		}
		if applied && (next.ClockIn != "9:42:00 AM" || next.Source != c.incoming) {
			t.Errorf("%s<-%s: got %+v", c.stored, c.incoming, next)
		}
	}
}

func TestApplyAnySourceFillsEmptyDay(t *testing.T) {
	next, applied, err := Apply(Record{Date: "2026-08-12"}, Patch{ClockIn: ptr("9:00:00 AM"), Source: "auto"})
	if err != nil || !applied || next.ClockIn != "9:00:00 AM" {
		t.Fatalf("got %+v applied=%v err=%v", next, applied, err)
	}
}

func TestApplyMergesFields(t *testing.T) {
	cur := Record{Date: "2026-08-12", ClockIn: "9:30:00 AM", Source: "hrms", Leave: true}
	next, _, err := Apply(cur, Patch{ClockOut: ptr("5:15:00 PM")})
	if err != nil || next.ClockIn != "9:30:00 AM" || !next.Leave || next.ClockOut != "5:15:00 PM" {
		t.Fatalf("clock-out must keep clock-in and leave: %+v err=%v", next, err)
	}
	next, _, _ = Apply(next, Patch{ClockOut: ptr("")})
	if next.ClockOut != "" {
		t.Errorf("empty clockOut should clear it: %+v", next)
	}
	next, _, _ = Apply(Record{Date: "2026-08-12", Leave: true}, Patch{Leave: ptr(false)})
	if !next.Empty() {
		t.Errorf("clearing leave on a leave-only day should leave an empty record: %+v", next)
	}
}

func TestApplyClockOutNeedsClockIn(t *testing.T) {
	if _, _, err := Apply(Record{Date: "2026-08-12"}, Patch{ClockOut: ptr("5:00:00 PM")}); !errors.Is(err, ErrNoClockIn) {
		t.Fatalf("err = %v, want ErrNoClockIn", err)
	}
}

func TestValidate(t *testing.T) {
	now := time.Date(2026, 8, 12, 11, 0, 0, 0, time.UTC)
	cases := []struct {
		name string
		date string
		p    Patch
		ok   bool
	}{
		{"clock-in now", "2026-08-12", Patch{ClockIn: ptr("10:59:00 AM"), Source: "hrms"}, true},
		{"within slack", "2026-08-12", Patch{ClockIn: ptr("11:14:00 AM"), Source: "manual"}, true},
		{"beyond slack", "2026-08-12", Patch{ClockIn: ptr("1:15:08 PM"), Source: "hrms"}, false},
		{"past day evening ok", "2026-08-11", Patch{ClockIn: ptr("5:30:00 PM"), Source: "hrms"}, true},
		{"future date", "2026-08-13", Patch{Leave: ptr(true)}, false},
		{"bad date", "12-08-2026", Patch{Leave: ptr(true)}, false},
		{"missing source", "2026-08-12", Patch{ClockIn: ptr("9:00:00 AM")}, false},
		{"unknown source", "2026-08-12", Patch{ClockIn: ptr("9:00:00 AM"), Source: "guess"}, false},
		{"bad clock-out", "2026-08-12", Patch{ClockOut: ptr("5pm")}, false},
		{"clear clock-out", "2026-08-12", Patch{ClockOut: ptr("")}, true},
		{"empty patch", "2026-08-12", Patch{}, false},
	}
	for _, c := range cases {
		err := Validate(c.date, c.p, now)
		if (err == nil) != c.ok {
			t.Errorf("%s: err=%v, want ok=%v", c.name, err, c.ok)
		}
	}
}
