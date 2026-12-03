package main

import (
	"slices"
	"testing"
)

func TestResolveTZDefault(t *testing.T) {
	t.Setenv("LUNCH_TZ", "")
	if got := resolveTZ().String(); got != "Asia/Dhaka" && got != "UTC" {
		t.Errorf("default tz = %s", got)
	}
}

func TestResolveTZOverride(t *testing.T) {
	t.Setenv("LUNCH_TZ", "America/New_York")
	if got := resolveTZ().String(); got != "America/New_York" {
		t.Errorf("override tz = %s", got)
	}
	t.Setenv("LUNCH_TZ", "Not/AZone")
	if got := resolveTZ().String(); got != "UTC" {
		t.Errorf("invalid tz should fall back to UTC, got %s", got)
	}
}

func TestSplitList(t *testing.T) {
	if got := splitList(" a , ,b,"); !slices.Equal(got, []string{"a", "b"}) {
		t.Errorf("splitList = %v", got)
	}
}

func TestCheckOwnerAllowsNonRoot(t *testing.T) {
	// Tests don't run as root; the guard must stay out of the way then.
	if err := checkOwner(t.TempDir()); err != nil {
		t.Errorf("checkOwner as non-root = %v", err)
	}
}

func TestExportExtension(t *testing.T) {
	out := t.TempDir() + "/ext.zip"
	if err := exportExtension([]string{out}); err != nil {
		t.Fatal(err)
	}
	if err := exportExtension(nil); err == nil {
		t.Error("missing path should be an error")
	}
}
