# Self-hosting the Lunch Tracker server

**You don't need a server to use Lunch Tracker.** The Chrome extension works entirely on its own. Run a server only if you want:

- your countdown on your **phone** (a small page you add to your home screen), and/or
- your days **synced** between the laptop and the phone (clock out from either one).

Each server belongs to **one person**. Your devices pair with it using one-time codes, and nobody else can read or write your data. The server is a single small program (about 10 MB, no database, no dependencies) that stores everything in two JSON files.

---

## What you need

- A machine reachable from the internet over **HTTPS**: a cheap VPS, a home server behind a tunnel, anything. HTTPS is required, because the extension refuses plain `http://` servers (except `localhost`) and phones only install HTTPS pages as apps.
- A domain or subdomain pointing at it, for example `lunch.example.com`.

Pick **one** of the two setups:

| | **A. Docker + Caddy** | **B. Binary + systemd + nginx** |
|---|---|---|
| Best when | You have a fresh server and a domain or subdomain to spare | You already run nginx with HTTPS for another site |
| HTTPS | Automatic (Caddy gets and renews certificates) | Your existing certificate |
| URL | `https://lunch.example.com/api/lunch` | `https://example.com/api/lunch` (a path on your site) |

> In both setups your **server URL** is the address ending in `/api/lunch`. That's what you type into the extension. The phone page is that URL plus `/widget`.

---

## A. Docker + Caddy (new domain, automatic HTTPS)

1. **DNS:** point `lunch.example.com` (an `A`/`AAAA` record) at your server. Make sure ports **80** and **443** are open.
2. **Get the code** on the server (your fork of this repository):
   ```bash
   git clone https://github.com/<you>/lunch-tracker.git
   cd lunch-tracker/server/deploy
   ```
3. **Start it:**
   ```bash
   DOMAIN=lunch.example.com docker compose up -d --build
   ```
   Caddy fetches a certificate on first start (give it a few seconds). Check `https://lunch.example.com/healthz`, which should show `{"ok":true,...}`, and `https://lunch.example.com/` for the guide page.
4. **Pair your devices:** see [Pairing](#pairing) below, using:
   ```bash
   docker compose exec lunch-tracker /lunch-tracker pair
   ```

Optional settings go in front of `docker compose` or in a `.env` file next to `docker-compose.yml`: `LUNCH_TZ` (default `Asia/Dhaka`), `VERSION` (shown on `/healthz`), and `HTTP_PORT`/`HTTPS_PORT` (default 80/443).

Your data lives in the Docker volume `lunch-data` and survives restarts and rebuilds.

---

## B. Binary + systemd + an existing nginx site

Use this if `example.com` already has nginx with HTTPS (e.g. certbot). The tracker then lives at `https://example.com/api/lunch/` next to your site.

1. **Get a binary.** Either download `lunch-tracker-linux-amd64` (or `-arm64`) from the repository's **Releases**, or build it on any machine with Go 1.25+:
   ```bash
   CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -o lunch-tracker ./server/cmd/lunch-tracker
   ```
2. **Install it as a service** (as root). The unit file has these steps at the top too:
   ```bash
   useradd --system --home /var/lib/lunch-tracker --shell /usr/sbin/nologin lunch-tracker
   install -d -o lunch-tracker -g lunch-tracker -m 0750 /var/lib/lunch-tracker
   install -m 0755 lunch-tracker /usr/local/bin/lunch-tracker
   cp server/deploy/lunch-tracker.service /etc/systemd/system/
   systemctl daemon-reload && systemctl enable --now lunch-tracker
   curl -s 127.0.0.1:5000/healthz
   ```
3. **Expose it through nginx:** paste [`server/deploy/nginx-location.conf`](../server/deploy/nginx-location.conf) into your site's `server { listen 443 ssl; ... }` block, then:
   ```bash
   nginx -t && systemctl reload nginx
   ```
4. **Pair your devices:** see below, using:
   ```bash
   sudo -u lunch-tracker env LUNCH_DATA_DIR=/var/lib/lunch-tracker lunch-tracker pair
   ```
   Always run the CLI **as the service user**. Run as root, it would create files the service can't read, so the program refuses and tells you the right command.

---

## Pairing

Every device gets its own token, created with a one-time code:

1. Run the `pair` command for your setup. It prints a code like `K7QM3P`, valid for **10 minutes**, usable **once**. Five wrong attempts cancel it.
2. **Laptop (Chrome extension):** open Lunch Tracker **Settings → Phone access**, enter the server URL (`https://lunch.example.com/api/lunch`) and the code, then click **Connect**. Chrome asks to allow access to that one site; allow it. Your existing days upload immediately.
3. **Phone:** run `pair` again for a fresh code, open `https://<server URL>/widget` on the phone, and enter it. Then use the browser's **Add to Home Screen** (Safari: Share → Add to Home Screen; Chrome: ⋮ → Add to Home screen).

Manage devices on the server:

```bash
lunch-tracker devices          # list paired devices
lunch-tracker revoke <id>      # unpair one (it must pair again to come back)
```

A device can also unpair itself: **Disconnect** in the extension, **Unpair** on the phone page.

---

## Configuration

All settings are environment variables. The defaults are right for most setups.

| Variable | Default | Meaning |
|---|---|---|
| `LUNCH_ADDR` | `127.0.0.1:5000` | Listen address. The Docker image uses `0.0.0.0:5000` inside the container. |
| `LUNCH_BASE_PATH` | `/api/lunch` | URL prefix for everything. `/` serves at the domain root; the server URL is then just `https://lunch.example.com`. |
| `LUNCH_TZ` | `Asia/Dhaka` | Timezone that decides what "today" is. Set it to your office's timezone. |
| `LUNCH_DATA_DIR` | `.` | Folder for `data.json` (your days) and `auth.json` (device token hashes). |
| `LUNCH_ALLOWED_ORIGINS` | `chrome-extension://*,http://localhost,http://127.0.0.1` | Browser origins allowed to call the API from another site. The extension and the phone page don't need changes here. |

What the server serves (all under the base path):

| Path | |
|---|---|
| `/` or `/guide` | How-to page for new users, with a download button for the extension |
| `/widget` | The phone page |
| `/download/lunch-tracker-extension.zip` | The Chrome extension, bundled into the server |
| `/v1/...` | The API (token-protected, except `POST /v1/pair`) |
| `/healthz` (also at the domain root) | Health check |

---

## Updating

- **Docker:** `git pull && docker compose up -d --build` (in `server/deploy`).
- **systemd:** replace `/usr/local/bin/lunch-tracker` with the new binary, then `systemctl restart lunch-tracker`.

Paired devices keep working across updates. The guide page's download button always offers the extension version bundled with the running server.

## Backups

Everything is in two small files in the data folder: `data.json` (the current workweek of days) and `auth.json` (hashes of device tokens). Copy them anywhere. To restore, put them back and restart. Losing `auth.json` only means pairing your devices again, and the extension re-uploads its two weeks of history when it reconnects.

Docker: `docker compose cp lunch-tracker:/data ./backup`.

## Security notes

- Tokens are random 32-byte values, and the server only stores their SHA-256 hashes. Pairing codes expire after 10 minutes, work once, and are cancelled after 5 wrong guesses.
- Only the guide page, the phone page shell, the extension download, pairing and `/healthz` are public. The phone page shell contains no data. Everything else needs a token.
- The pages are served with a strict Content-Security-Policy (no inline or third-party scripts).
- The server never contacts HRMS or anything else. It only stores what your own devices send it.

## Troubleshooting

| Symptom | Fix |
|---|---|
| Extension says *"Chrome permission … was not granted"* | Click **Connect** again and choose **Allow** when Chrome asks. |
| Extension says *"pairing code is wrong or expired"* | Codes last 10 minutes and work once. Run `pair` again. |
| `pair` says *"running as root, but … belongs to uid …"* | Use the command it prints (run as the service user). |
| Phone page keeps asking to pair | The token was revoked, or the browser's site data was cleared. Pair again. |
| Dates are a day off in the evening | Set `LUNCH_TZ` to your office timezone and restart. |
| `docker compose up` fails at Caddy | DNS isn't pointing at the server yet, or ports 80/443 are blocked. Check `docker compose logs caddy`. |
