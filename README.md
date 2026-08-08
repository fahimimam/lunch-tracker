# Lunch Eligibility Tracker

A two-part system that keeps a personal lunch-eligibility countdown in sync
between the Pathao HRMS web UI (Tampermonkey userscript) and a lightweight
Go backend hosted on a VPS behind Nginx.

* Production domain: `https://<your-domain>`
* Backend bind: `http://127.0.0.1:5000`
* Exposed path:  `https://<your-domain>/api/lunch/*`
* Policy: 6h 45m after clock-in ⇒ eligible for lunch
* Off-days at Pathao: **Friday and Saturday** (Sunday is a regular workday)

```
+--------------------+   HTTPS POST   +-------------------+   proxy_pass   +--------------------+
| Pathao HRMS page   |  /api/lunch/   |   Nginx (TLS)     |  (127.0.0.1)  |  Go service :5000  |
| + Tampermonkey     | -------------- | <your-name>.sytes.  | -------------- |  (main.go)         |
|   userscript       |   clockin      |       net         |                |                    |
+--------------------+                +-------------------+                +--------------------+
                                                                                     |
                                                                       reads/writes data.json
                                                                                     v
                                                                            +---------------+
                                                                            |  data.json    |
                                                                            +---------------+

  The widget page (/api/lunch/widget) and the Chrome new-tab page (separate
  LunchLine extension) both poll /api/lunch/state every minute. The HRMS
  userscript posts once per fresh clock-in, deduped per local calendar day.
```

## Repository contents

| File | Purpose |
| ---- | ------- |
| `main.go` | Stdlib-only Go HTTP server, listens on `:5000`, persists to `data.json`. Single source of truth for the lunch-eligibility state machine. |
| `widget.go` | Loads the embedded widget template via `//go:embed`. |
| `widget.go.tmpl` | The widget's HTML + CSS + JS, embedded into the binary. Edit this rather than `main.go` for UI tweaks. |
| `state_test.go` | Unit tests for `computeState`, weekend detection, timezone resolution, leave transitions. |
| `cors_test.go` | Unit tests for the CORS pattern matcher. |
| `lunch-tracker.user.js` | Tampermonkey script that watches `<h6>Checked In</h6>`, renders an inline **section** at the bottom of the HRMS body, and POSTs to the backend. |
| `data.json` | Created at runtime, contains one record per `YYYY-MM-DD`. Atomic writes via tmp + rename. |
| `Makefile` | Wraps the common dev workflows (`make test`, `make linux`, `make ship`, …). |
| `nginx.conf.example` | Reference Nginx server block to expose `/api/lunch`. |
| `widget.html` | Stale local copy of an older widget; kept for offline reference. Use `widget.go.tmpl` instead. |
| `shipLunchTracker.txt` | Original hand-rolled ship recipe. Use `make ship` instead. |
| `go.mod` | Module declaration, no external deps. |
| `package.json` | Node tooling for jsdom-based userscript tests (kept around, optional). |

## HTTP API

All responses are JSON unless noted. CORS allows the origins listed in
`allowedOrigins` (see `main.go`) so the script on `*.pathao.com` can post
without mixed-content warnings.

### `POST /api/lunch/clockin`

The HRMS userscript posts this whenever it observes a fresh "Checked In"
time. Idempotent per-date.

Request body:

```json
{
  "date":    "2026-08-06",
  "clockIn": "12:56:07 PM"
}
```

| Status | Body | Notes |
| ------ | ---- | ----- |
| `200`  | `{ "ok": true, "savedAt": ..., "record": {...} }` | Replaces any prior clock-in for the same date. |
| `400`  | `{ "error": "..." }` | Malformed JSON, bad date, unparseable time. |
| `415`  | plain text | Wrong `Content-Type`. |
| `500`  | `{ "error": "persistence failure" }` | Disk write failed. |

### `POST /api/lunch/leave`

Mark (or clear) leave for a given date. Called by both the widget's
"Mark on leave" button and the userscript's button.

Request body:

```json
{ "date": "2026-08-06", "leave": true }
```

Response (`200`): `{ "ok": true, "date": "...", "leave": true }`.
The backend stores `ClockIn: "12:00:00 AM"` as a placeholder if there is
no real clock-in for that date yet — the `leave` flag is what matters.

### `GET /api/lunch/state`

The canonical, minimal-state payload. Polled every 60s by the userscript
and the standalone widget.

```json
{
  "status":     "NotClockedIn | ClockedIn | Eligible | OnLeave | Weekend",
  "date":       "2026-08-09",
  "clockIn":    "9:31:02 AM",
  "targetExit": "4:16:02 PM",
  "targetMs":   1754735762000,
  "savedAt":    1754729400,
  "eligible":   false,
  "weekend":    false,
  "leave":      false,
  "message":    "06:31:18 until lunch eligibility",
  "updatedAt":  1754729400,
  "nowMs":      1754732160000
}
```

Field guide:

* `status` is the canonical variant. The widget and the userscript pick
  their render from this string.
* `targetMs` is the unix-ms of the eligibility threshold (clock-in +
  6h45m). The widget uses it for the live tick without re-fetching.
* `nowMs` lets the client detect clock drift if it ever needs to.
* `weekend` is `true` only on Friday and Saturday.
* `leave` is `true` when the date is marked on leave.

### `GET /api/lunch/widget`

Self-contained HTML page (dark glassmorphism). Open it directly at
`https://<your-domain>/api/lunch/widget`. Renders one of five
variants based on `state.status`, plus a history table for every
persisted record. Live countdown ticks in JS using `targetMs`.

### `GET /healthz`

```json
{ "ok": true, "records": 12, "time": "2026-08-09T15:00:00+06:00" }
```

## State machine

`computeState(snap, now)` is the single source of truth used by every
surface. It returns one of five variants:

| Status | Triggered when | UI behaviour |
| ------ | -------------- | ------------ |
| `Weekend` | `now` is Friday or Saturday | "Off day — enjoy!" No leave button, no countdown. |
| `OnLeave` | record exists for today with `Leave=true` | "Marked as on leave." Shows "Clear leave" button. |
| `NotClockedIn` | weekday, no record today, no leave | "Not clocked in yet today." Shows "Mark on leave" button. |
| `ClockedIn` | clock-in + 6h45m > now | Live HH:MM:SS countdown. Shows "Mark on leave" button. |
| `Eligible` | now ≥ clock-in + 6h45m | Green "Eligible for lunch — step away!" Switches pill to "less than 5 minutes" near the threshold. |

Edge cases handled explicitly:

* A weekend day that *does* have a stored clock-in still renders as
  `Weekend`. The clock-in is shown in the history table but the active
  card ignores it.
* A clock-in row whose string can't be parsed (corrupt data) is treated
  as `NotClockedIn` with a diagnostic message rather than 500'ing.
* The leave-toggle button is hidden on weekends — there's nothing to
  toggle on an off day.

## Timezone handling

The server pins its `time.Local` to `Asia/Dhaka` at boot, overridable via
the `LUNCH_TZ` env var (any IANA name that `time.LoadLocation` accepts).
This is critical because `time.Time.Format("2006-01-02")` uses the
*time's* location, but `time.Now()` defaults to UTC on a typical VPS,
so "today" and the day-of-week check would silently disagree with the
user's local day around 18:00–00:00 UTC.

If `Asia/Dhaka` cannot be loaded on the host (rare on stock images),
the service falls back to `UTC` and logs a warning. Set `LUNCH_TZ` to
override in any other timezone.

## Running the backend

### Local dev

```bash
go run ./
curl -i http://127.0.0.1:5000/healthz
```

If port 5000 is taken (macOS AirPlay Receiver is the usual culprit),
override with `LUNCH_ADDR=:5050`. The listen address is otherwise
fixed at `127.0.0.1:5000` to match the Nginx upstream.

### Cross-compile and ship to Linux VPS

From `shipLunchTracker.txt` (always cross-compile from macOS):

```bash
GOOS=linux GOARCH=amd64 go build -ldflags="-s -w" -trimpath \
    -o lunch-tracker.linux main.go
file lunch-tracker.linux   # must say ELF, not Mach-O
md5 lunch-tracker.linux

scp lunch-tracker.linux <vps-user>@<vps-ip-or-host>:/tmp/lunch-tracker.linux.new
ssh <your-domain>
sudo install -m 0755 /tmp/lunch-tracker.linux.new /usr/local/bin/lunch-tracker
sudo systemctl restart lunch-tracker.service
sudo systemctl status lunch-tracker.service --no-pager
```

Verify:

```bash
curl -s https://<your-domain>/api/lunch/state | jq .
curl -sI https://<your-domain>/api/lunch/widget | head -1
curl -s -X OPTIONS https://<your-domain>/api/lunch/state \
     -H 'Origin: https://www.google.com' \
     -H 'Access-Control-Request-Method: GET' -I | grep -i access-control
curl -s https://<your-domain>/healthz | jq .
```

### systemd unit

```ini
# /etc/systemd/system/lunch-tracker.service
[Unit]
Description=Lunch Tracker backend
After=network.target

[Service]
User=www-data
WorkingDirectory=/srv/lunch-tracker
ExecStart=/srv/lunch-tracker/lunch-tracker
Restart=on-failure
RestartSec=2s
Environment=GIN_MODE=release
# Optional: override the timezone without rebuilding the binary.
# Environment=LUNCH_TZ=Asia/Dhaka

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now lunch-tracker
```

A failure of `ExecStart` typically shows up as `status=203/EXEC` in
`systemctl status`. See the *Bugs we faced* section for the macOS
Mach-O → Linux VPS variant of that failure.

## Nginx configuration

`nginx.conf.example` ships a drop-in server block:

```nginx
server {
  listen 443 ssl http2;
  server_name <your-domain>;

  ssl_certificate     /etc/letsencrypt/live/<your-domain>/fullchain.pem;
  ssl_certificate_key /etc/letsencrypt/live/<your-domain>/privkey.pem;

  location /api/lunch/ {
    proxy_pass         http://127.0.0.1:5000;
    proxy_http_version 1.1;
    proxy_set_header   Host              $host;
    proxy_set_header   X-Real-IP         $remote_addr;
    proxy_set_header   X-Forwarded-For   $proxy_add_x_forwarded_for;
    proxy_set_header   X-Forwarded-Proto $scheme;
    proxy_read_timeout 15s;
  }

  location = /healthz { proxy_pass http://127.0.0.1:5000; }

  root /var/www/<your-domain>;
  index index.html;
}
```

Reload after editing:

```bash
sudo nginx -t && sudo systemctl reload nginx
```

## Tampermonkey userscript

1. Install Tampermonkey (or Violentmonkey).
2. Create a new userscript and paste `lunch-tracker.user.js`.
3. Open any `*.pathao.com/*` or `*.pathaohr.live/*` page. The script
   matches both, so it works on either the legacy or migrated HRMS host.
4. When `<h6>Checked In</h6> + <span>...</span>` appears in the DOM,
   the section is appended at the bottom of `<body>` with HRMS-matched
   styling.

### Section variants

The inline section renders one of five variants:

* **Weekend** — Fri/Sat. Status pill `Weekend`, no actions.
* **On leave** — the user pressed "Mark on leave". Shows "Clear leave".
* **Not at office yet** — weekday with no clock-in and no leave flag.
  Shows "Mark on leave".
* **Counting down** — clock-in observed, ticking down to 6h 45m. Live
  "Xh YYm ZZs" + meta line. Shows "Mark on leave".
* **Eligible for lunch** — threshold crossed. Pill turns green; meta
  shows how long it's been since the threshold.

### Behaviour details

* Watches the page via `MutationObserver` on `document.body` (debounced
  400 ms) **and** a 1 s polling fallback. Belt and braces, because
  Pathao's SPA re-renders asynchronously and we cannot rely on a single
  observer callback.
* POSTs `{ date, clockIn }` to the backend at most once per
  `(localDate, clockInIsoString)` pair. The dedupe key is persisted in
  `GM_setValue` (with `sessionStorage` fallback) so refreshing the
  HRMS page does not trigger a redundant write.
* Leave toggle uses `GM_xmlhttpRequest` (not `fetch`) so it works
  across origins without CORS preflight noise.
* A `setTimeout` re-renders the section at local 00:00, clearing the
  yesterday's leave flag and re-deciding the variant for the new day.

### Sidebar overlap fix

Pathao's left sidebar uses `position:fixed/relative` with a high
z-index when expanded. The section uses `position:relative` and
`z-index: 2147483000` so it always paints on top of any sidebar
element that visually overlaps it.

### Error handling

A top-level `try/catch` around `bootPathao()` logs any boot failure to
`console.error`. A window-level `error` listener re-logs anything
whose `filename` matches `/lunch-tracker/`. Tampermonkey suppresses
userscript errors by default, so these are the two channels we have
to surface problems.

## Security notes

* Everything is HTTPS on the public side; mixed content is therefore a
  non-issue.
* CORS is whitelisted to `https://<your-domain>`,
  `https://*.pathao.com`, `https://www.google.com` (Chrome new-tab),
  plus loopback for local development.
* Persistence is a single JSON file written via tmp + rename so a
  crash mid-write cannot corrupt the dataset.
* No secrets, no tokens, no cookies; the only persisted data is your
  own clock-in time and date.

## Local development

A `Makefile` wraps the common workflows:

```bash
make test       # run all Go tests
make vet        # run go vet
make run        # run the backend locally on :5000
make build      # build for the host platform
make linux      # cross-compile to Linux amd64
make ship       # upload + restart on the VPS (prints the commands)
make clean      # remove build artifacts
make all        # vet + test + linux
```

Or by hand:

```bash
# Run the backend
go run ./

# Run the tests
go test ./...

# Smoke-test the endpoints
curl -i http://127.0.0.1:5000/healthz
curl -i -X POST http://127.0.0.1:5000/api/lunch/clockin \
  -H 'Content-Type: application/json' \
  -d '{"date":"2026-08-06","clockIn":"09:31:02 AM"}'
curl -s http://127.0.0.1:5000/api/lunch/widget | head -n 20
```

To test the userscript locally, temporarily add
`@match http://localhost/*` and load a tiny test page that injects
`<h6>Checked In</h6><span>9:31:02 AM</span>` into the DOM.

## Bugs we faced

A running log of the surprises that cost us an evening each. Keep these
in mind when changing anything.

### 1. Sunday should be a workday, not a weekend

**Symptom:** On Sunday the widget rendered `Weekend — Off day — enjoy!`
and the HRMS userscript hid the countdown.

**Cause:** The first version of `isPathaoWeekend` treated any of
Fri/Sat/Sun as a weekend. That is the calendar weekend in BD but not
the Pathao policy.

**Fix:** `isPathaoWeekend` now returns true only on Friday and Saturday.
Sunday is treated as a regular workday in both the Go backend
(`computeState`) and the userscript (`isPathaoWeekend` in
`lunch-tracker.user.js`). A regression test in `state_test.go`
(`TestSundayNotWeekend`) guards against this coming back.

### 2. Widget stuck on yesterday's data

**Symptom:** Open the widget on Monday morning at 9 am and it still
showed Sunday's clock-in, the Sunday status, and a 0-second countdown.

**Cause:** `handleWidget` originally looked up "the most recently
saved record" and rendered *that*. If the user opened the widget
after midnight on a weekend, it would happily render the last
weekday's record and pretend today was that day.

**Fix:** `handleWidget` now calls `computeState(snapshot, time.Now())`
so the active variant is always "today" in the server's local TZ. The
history table at the bottom still shows every record for auditing.

### 3. Mach-O binary deployed to a Linux VPS → `jq: parse error`

**Symptom:**

```
$ curl -s https://<your-domain>/api/lunch/state | jq .
jq: parse error: Invalid numeric literal at line 1, column 7
```

**Cause:** We had built `lunch-tracker.linux` on macOS without setting
`GOOS=linux GOARCH=amd64`, so the file was a Mach-O arm64 binary. The
Linux VPS could not `execve()` it → systemd reported `status=203/EXEC`
→ Nginx returned 502 HTML → jq tried to parse HTML as JSON. The md5 of
the binary matched what we thought we shipped, which made the
mismatch harder to spot. `file lunch-tracker.linux` would have caught
it instantly.

**Fix:** Always cross-compile with `GOOS=linux GOARCH=amd64 go build
-ldflags="-s -w" -trimpath -o lunch-tracker.linux main.go`. The deploy
recipe in `shipLunchTracker.txt` runs `file` on the output as a guard.

### 4. Date showed Aug 8 when today is Aug 9

**Symptom:** Today is Aug 9 (Sunday) in Asia/Dhaka. The VPS clock is
UTC and was around 18:00 on Aug 8. The widget and `/api/lunch/state`
both returned `"date": "2026-08-08"`.

**Cause:** `time.Now().Format("2006-01-02")` returned the *server's*
local date (UTC), not the user's. Around 18:00–00:00 UTC the date and
day-of-week seen by the API silently disagreed with what the user in
BD was experiencing.

**Fix:** `resolveLocalTZ()` loads `Asia/Dhaka` and assigns it to
`time.Local` before anything else runs. The `LUNCH_TZ` env var lets
non-BD deployments override it. `TestDateRolloverAcrossTimezones`
and `TestProductionHotPath` in `state_test.go` pin the behaviour.

> Subtle point that bit us once: `time.Time.Format` formats against
> the *time's* location, not `time.Local`. So `now.Format(...)` is
> fine once `time.Local = Asia/Dhaka`, but `t.Format(...)` for a `t`
> built in UTC will still format against UTC. If you ever need to
> format an arbitrary `time.Time` in the user's TZ, use
> `t.In(loc).Format(...)` or build `t` in `loc` to begin with.

### 5. Sidebar overshadowing the inline section

**Symptom:** When the Pathao left sidebar was expanded, it visually
covered the inline section at the bottom of the page.

**Cause:** Pathao's sidebar uses `position:fixed/relative` with a high
z-index when expanded. The original floating widget sat at a fixed
position that the sidebar would overlap.

**Fix:** The section is now appended to `<body>` with
`position:relative; z-index: 2147483000` so it paints on top of any
overlapping sidebar element. Earlier attempts to mount the section
inside an HRMS-supplied grid column (`body > div > div > div > div`)
disappeared after the SPA re-rendered, so we reverted to
`document.body.appendChild`.

### 6. `GM_info is not defined` in DevTools

**Symptom:** Tampermonkey userscript console reported
`Uncaught ReferenceError: GM_info is not defined`.

**Cause:** `GM_info` is not bridged to the page's global scope by
Tampermonkey's default `window` wrapper. The script was actually
running fine — the error came from a probe we were running from the
DevTools console, not from the userscript itself.

**Fix:** None required in the script. Diagnostic noise only.

### 7. CORS preflight from Chrome new-tab page

**Symptom:** LunchLine's Chrome new-tab page couldn't read
`/api/lunch/state` from `https://www.google.com`.

**Cause:** The default CORS handler only allowed `*.pathao.com` and
`<your-domain>`. A cross-origin fetch from `www.google.com`
needed that origin on the allow-list.

**Fix:** Added `https://www.google.com` to `allowedOrigins`. The
preflight (`OPTIONS`) is short-circuited with `204 No Content`.

## What ships next

* Per-day override UI for past dates (currently you can only toggle
  leave for "today"). The leave-toggle endpoint already accepts any
  `YYYY-MM-DD`, only the widget button is limited to today.
* Optional Slack/Discord webhook for when eligibility flips, so you
  don't have to glance at the widget. The state machine already
  produces the event — only the notification path is missing.