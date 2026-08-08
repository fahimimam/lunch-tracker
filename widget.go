package main

import (
	_ "embed"
)

// widgetHTML is the dark-mode glassmorphism widget page rendered by
// /api/lunch/widget. It lives in widget.go.tmpl so the HTML, CSS, and
// embedded JavaScript can be edited without touching the Go source.
//
// The template uses .State.Status (one of Weekend / OnLeave /
// NotClockedIn / ClockedIn / Eligible) to pick the right variant, the
// targetExitFor FuncMap helper to render the per-row target in the
// history table, and a couple of data-* attributes that the embedded
// JS reads to drive the live countdown tick, leave toggle, and
// midnight auto-reload.
//
//go:embed widget.go.tmpl
var widgetHTML string