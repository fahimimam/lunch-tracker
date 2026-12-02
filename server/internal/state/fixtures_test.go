package state

import (
	"encoding/json"
	"errors"
	"os"
	"testing"
	"time"
)

// The same file drives extension/test/parity.test.js, so the Go server
// and the Chrome extension are proven to agree case by case.
const fixturePath = "../../../contract/fixtures/compute.json"

type fixtureFile struct {
	Compute []struct {
		Name    string            `json:"name"`
		Now     string            `json:"now"`
		Records map[string]Record `json:"records"`
		Want    map[string]any    `json:"want"`
	} `json:"compute"`
	Merge []struct {
		Name    string         `json:"name"`
		Current *Record        `json:"current"`
		Patch   Patch          `json:"patch"`
		Want    map[string]any `json:"want"`
	} `json:"merge"`
	Validate []struct {
		Name  string `json:"name"`
		Now   string `json:"now"`
		Date  string `json:"date"`
		Patch Patch  `json:"patch"`
		OK    bool   `json:"ok"`
	} `json:"validate"`
}

func loadFixtures(t *testing.T) (fixtureFile, *time.Location) {
	t.Helper()
	b, err := os.ReadFile(fixturePath)
	if err != nil {
		t.Fatal(err)
	}
	var f fixtureFile
	if err := json.Unmarshal(b, &f); err != nil {
		t.Fatal(err)
	}
	loc, err := time.LoadLocation(Policy.DefaultTimezone)
	if err != nil {
		t.Skipf("%s unavailable: %v", Policy.DefaultTimezone, err)
	}
	return f, loc
}

func parseNow(t *testing.T, s string, loc *time.Location) time.Time {
	t.Helper()
	now, err := time.ParseInLocation("2006-01-02T15:04:05", s, loc)
	if err != nil {
		t.Fatal(err)
	}
	return now
}

// asMap round-trips v through JSON so fields compare by their wire names.
func asMap(t *testing.T, v any) map[string]any {
	t.Helper()
	b, _ := json.Marshal(v)
	var m map[string]any
	_ = json.Unmarshal(b, &m)
	return m
}

func checkWant(t *testing.T, got, want map[string]any) {
	t.Helper()
	for k, w := range want {
		g, ok := got[k]
		if !ok {
			g = zeroFor(w)
		}
		if gf, ok := g.(float64); ok {
			if wf, ok := w.(float64); ok && gf == wf {
				continue
			}
		}
		if g != w {
			t.Errorf("%s = %#v, want %#v", k, g, w)
		}
	}
}

func zeroFor(v any) any {
	switch v.(type) {
	case string:
		return ""
	case bool:
		return false
	case float64:
		return float64(0)
	}
	return nil
}

func TestParityCompute(t *testing.T) {
	f, loc := loadFixtures(t)
	for _, c := range f.Compute {
		t.Run(c.Name, func(t *testing.T) {
			checkWant(t, asMap(t, Compute(c.Records, parseNow(t, c.Now, loc))), c.Want)
		})
	}
}

func TestParityMerge(t *testing.T) {
	f, _ := loadFixtures(t)
	for _, c := range f.Merge {
		t.Run(c.Name, func(t *testing.T) {
			cur := Record{Date: "2026-08-12"}
			if c.Current != nil {
				cur = *c.Current
				cur.Date = "2026-08-12"
			}
			next, applied, err := Apply(cur, c.Patch)
			if want, ok := c.Want["error"]; ok {
				if want != "no-clock-in" || !errors.Is(err, ErrNoClockIn) {
					t.Fatalf("err = %v, want %v", err, want)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			got := asMap(t, next)
			got["applied"] = applied
			got["empty"] = next.Empty()
			checkWant(t, got, c.Want)
		})
	}
}

func TestParityValidate(t *testing.T) {
	f, loc := loadFixtures(t)
	for _, c := range f.Validate {
		t.Run(c.Name, func(t *testing.T) {
			err := Validate(c.Date, c.Patch, parseNow(t, c.Now, loc))
			if (err == nil) != c.OK {
				t.Errorf("err = %v, want ok=%v", err, c.OK)
			}
		})
	}
}
