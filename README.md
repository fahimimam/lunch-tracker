# Lunch Eligibility Tracker

A two-part system that keeps a personal lunch-eligibility countdown in sync
between the Pathao HRMS web UI (Tampermonkey userscript) and a lightweight
Go backend hosted on a VPS behind Nginx.

* Production domain: `https://<your-domain>`
* Backend bind: `http://127.0.0.1:5000`
* Exposed path:  `https://<your-domain>/api/lunch/*`

```
+--------------------+   HTTPS POST   +-------------------+   proxy_pass   +--------------------+
| Pathao HRMS page   |  /api/lunch/   |   Nginx (TLS)     |  (unix-socket  |  Go service :5000  |
| + Tampermonkey     | -------------- | <your-name>.sytes.  |   or 127.0.0.1)|  (main.go)         |
|   userscript       |   clockin      |       net         | -------------- |                    |
+--------------------+                +-------------------+                +--------------------+
                                                                                     |
                                                                       reads/writes data.json
                                                                                     v
                                                                            +---------------+
                                                                            |  data.json    |
                                                                            +---------------+
```

## Components

| File | Purpose |
| ---- | ------- |
| `main.go` | Stdlib-only Go HTTP server, listens on `:5000`, persists to `data.json`. |
| `lunch-tracker.user.js` | Tampermonkey script that watches `<h6>Checked In</h6>`, renders an inline card, and POSTs to the backend. |
| `data.json` | Created at runtime, contains one record per `YYYY-MM-DD`. |
| `nginx.conf.example` | Reference Nginx server block to expose `/api/lunch`. |

## HTTP API

### `POST /api/lunch/clockin`

```json
{
  "date":    "2026-08-06",
  "clockIn": "12:56:07 PM"
}
```

Responses:

| Status | Body | Notes |
| ------ | ---- | ----- |
| `200`  | `{ "ok": true, "savedAt": ..., "record": {...} }` | Idempotent per-date: replaces the previous clock-in for the same date. |
| `400`  | `{ "error": "..." }` | Malformed payload or unparseable time. |
| `500`  | `{ "error": "persistence failure" }` | Disk write failed. |

### `GET /api/lunch/widget`

Self-contained HTML page (dark glassmorphism) — opens with
`https://<your-domain>/api/lunch/widget`.

### `GET /healthz`

```json
{ "ok": true, "records": 12, "time": "2026-08-06T10:00:00+06:00" }
```

## Running the backend

```bash
go build -o lunch-tracker ./
./lunch-tracker
```

Or with systemd:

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

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now lunch-tracker
```

## Nginx configuration

`nginx.conf.example` ships a drop-in server block. Key bits:

```nginx
server {
  listen 443 ssl http2;
  server_name <your-domain>;

  ssl_certificate     /etc/letsencrypt/live/<your-domain>/fullchain.pem;
  ssl_certificate_key /etc/letsencrypt/live/<your-domain>/privkey.pem;

  # Proxy every /api/lunch/* request to the Go service.
  location /api/lunch/ {
    proxy_pass         http://127.0.0.1:5000;
    proxy_http_version 1.1;
    proxy_set_header   Host              $host;
    proxy_set_header   X-Real-IP         $remote_addr;
    proxy_set_header   X-Forwarded-For   $proxy_add_x_forwarded_for;
    proxy_set_header   X-Forwarded-Proto $scheme;
    proxy_read_timeout 15s;
  }

  # Health check outside /api/lunch is fine here, but optional.
  location = /healthz { proxy_pass http://127.0.0.1:5000; }

  # Anything else can be served by your existing static site.
  root /var/www/<your-domain>;
  index index.html;
}
```

Reload Nginx:

```bash
sudo nginx -t && sudo systemctl reload nginx
```

## Tampermonkey userscript

1. Install Tampermonkey (or Violentmonkey) in the browser you use for HRMS.
2. Create a new userscript and paste the contents of
   `lunch-tracker.user.js`.
3. Open any `*.pathao.com/*` page that surfaces the **Checked In** label.
   The inline card appears under the same Paper as soon as the DOM
   contains `<h6>Checked In</h6> + <span>...</span>`.
4. A silent HTTPS POST is dispatched to
   `https://<your-domain>/api/lunch/clockin`. You can verify it
   from DevTools → Network.

### What the script does

* Renders a self-contained, inline `Lunch Eligibility` card directly
  under the existing Pathao Material card (no React grid changes).
* Computes the target exit time locally as **clock-in + 6h 45m**.
* Ticks a `HH:MM:SS` countdown every second.
* Detects `<h6>Checked In</h6>` robustly via a `MutationObserver` and
  a 2 s fallback polling loop.
* POSTs `{ date, clockIn }` to the backend at most once per
  `(date, clockIn)` pair — the dedupe key is persisted through
  `GM_setValue` when available, otherwise `sessionStorage`.

## Security notes

* Everything is HTTPS on the public side; mixed content is therefore a
  non-issue.
* CORS is whitelisted to `https://<your-domain>` and
  `https://*.pathao.com` (plus loopback for local development).
* Persistence is a single JSON file written via `tmp + rename` so a
  crash mid-write cannot corrupt the dataset.
* No secrets, no tokens, no cookies; the only persisted data is your
  own clock-in time and date.

## Local development

```bash
# Run the backend
go run ./

# Smoke-test the endpoints
curl -i http://127.0.0.1:5000/healthz
curl -i -X POST http://127.0.0.1:5000/api/lunch/clockin \
  -H 'Content-Type: application/json' \
  -d '{"date":"2026-08-06","clockIn":"09:31:02 AM"}'
curl -s http://127.0.0.1:5000/api/lunch/widget | head -n 20
```

Then open `lunch-tracker.user.js` in Tampermonkey with
`@match *://localhost/*` temporarily changed, or just use the local
HTML widget in your browser.