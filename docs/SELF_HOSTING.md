# Self-hosting the Lunch Tracker server

**You don't need a server to use Lunch Tracker.** The Chrome extension works entirely on its own. Run a server only if you want:

- your countdown on your **phone** (a small page you add to your home screen), and/or
- your days **synced** between the laptop and the phone (clock out from either one).

Each server belongs to **one person**. Your devices pair with it using one-time codes, and nobody else can read or write your data. The server is one small Go program: about 10 MB on disk and around 6 MB of memory while running, with no database or runtime to install. It stores everything in two JSON files.

The `deploy/` folder is a complete kit for the classic small-VPS setup: **systemd + nginx + Let's Encrypt (certbot)**.

| File | Runs on | Does |
|---|---|---|
| `deploy/deploy.sh` | your laptop | test, cross-compile, upload, restart, health check |
| `deploy/setup-vps.sh` | the server, once | service user, data folder, systemd unit, the `lunch-tracker-ctl` helper |
| `deploy/lunch-tracker.service` | | the hardened systemd unit (installed by `setup-vps.sh`) |
| `deploy/enable-domain.sh` | the server | publish on its **own (sub)domain** with a certificate |
| `deploy/nginx-location.conf` | | or publish under a **path of a site you already have** |

---

## What you need

- A Linux server (Ubuntu/Debian; any architecture) with **nginx** and **certbot** (`sudo apt install nginx certbot python3-certbot-nginx`), ports 80 and 443 open.
- An **ssh alias** for it in `~/.ssh/config` that logs in with a key and can `sudo` without a password. `deploy.sh` runs non-interactively.
- **Go 1.25+** on your laptop (the server itself needs no Go).
- **HTTPS.** The extension refuses plain `http://` servers (except `localhost`), and phones only install HTTPS pages as apps.

Your **server URL** (what you type into the extension) always ends in `/api/lunch`, e.g. `https://lunch.example.com/api/lunch`. The phone page is that URL plus `/widget`.

---

## 1. Deploy and set up (once)

On your laptop, in your fork of this repository:

```bash
LUNCH_HOST=myvps deploy/deploy.sh
```

The first time, it uploads the program and the kit to `/opt/lunch-tracker/` and tells you to run the one-time setup:

```bash
ssh myvps 'sudo bash /opt/lunch-tracker/deploy/setup-vps.sh'
```

This creates the `lunch-tracker` system user, the data folder `/var/lib/lunch-tracker`, an optional settings file `/etc/lunch-tracker/env`, the systemd unit and the `lunch-tracker-ctl` helper. Then it starts the service on `127.0.0.1:5000` (not reachable from outside yet). It's safe to run again, and lists how to undo everything at the top.

> Moving from an older install? Bring your days along with
> `sudo IMPORT_DATA=/path/to/old/data.json bash /opt/lunch-tracker/deploy/setup-vps.sh`.

## 2. Publish it over HTTPS (pick one)

**A. Its own subdomain**, e.g. `lunch.example.com`. Point an `A` record at the server, then:

```bash
ssh myvps 'sudo bash /opt/lunch-tracker/deploy/enable-domain.sh lunch.example.com'
```

The script checks that DNS points at this server, gets a certificate first, and only then enables the HTTPS site. It's never served over plain HTTP. certbot renews the certificate automatically.

**B. A path on a site you already have**, e.g. `https://example.com/api/lunch/`. Put [`deploy/nginx-location.conf`](../deploy/nginx-location.conf) into that site's `server { listen 443 ssl; ... }` block (or save it as `/etc/nginx/snippets/lunch-tracker.conf` and `include snippets/lunch-tracker.conf;`), then:

```bash
sudo nginx -t && sudo systemctl reload nginx
```

Check: `https://<your server URL>/` shows the guide page, and `https://<your server URL>/healthz` shows `{"ok":true,...}`.

## 3. Pair your devices

Every device gets its own token, created with a one-time code:

```bash
ssh myvps 'sudo lunch-tracker-ctl pair'
```

It prints a code like `K7QM3P`, valid for **10 minutes**, usable **once**. Five wrong attempts cancel it.

- **Laptop (Chrome extension):** Lunch Tracker **Settings → Phone access**, enter the server URL and the code, then click **Connect**. Chrome asks to allow access to that one site; allow it. Your existing days upload immediately.
- **Phone:** run `pair` again for a fresh code, open `<server URL>/widget` on the phone, and enter it. Then **Add to Home Screen** (Safari: Share → Add to Home Screen; Chrome: ⋮ → Add to Home screen).

```bash
sudo lunch-tracker-ctl devices       # list paired devices
sudo lunch-tracker-ctl revoke <id>   # unpair one (it must pair again to come back)
```

A device can also unpair itself: **Disconnect** in the extension, **Unpair** on the phone page.

> Always go through `lunch-tracker-ctl`. It runs the program as the service user. Running the program directly as root is refused, because files it created would be unreadable to the service.

---

## Updating

```bash
LUNCH_HOST=myvps deploy/deploy.sh
```

It refuses uncommitted changes, runs the tests, swaps the program in, restarts and waits for `/healthz`. Paired devices keep working. The guide page's download button always offers the extension version bundled with the running server.

## Configuration

Defaults are right for most setups. To change one, put it in `/etc/lunch-tracker/env` (e.g. `LUNCH_TZ=Asia/Dhaka`) and run `sudo systemctl restart lunch-tracker`.

| Variable | Default | Meaning |
|---|---|---|
| `LUNCH_TZ` | `Asia/Dhaka` | Timezone that decides what "today" is. Set it to your office's timezone. |
| `LUNCH_BASE_PATH` | `/api/lunch` | URL prefix for everything. If you change it, change the nginx `location` to match. |
| `LUNCH_ALLOWED_ORIGINS` | `chrome-extension://*,http://localhost,http://127.0.0.1` | Browser origins allowed to call the API from another site. The extension and the phone page need no changes. |
| `LUNCH_ADDR` | `127.0.0.1:5000` | Listen address (set in the unit). Keep it on 127.0.0.1 behind nginx. |
| `LUNCH_DATA_DIR` | `/var/lib/lunch-tracker` | Data folder (set in the unit). |

What the server serves (all under the base path):

| Path | |
|---|---|
| `/` or `/guide` | How-to page for new users, with a download button for the extension |
| `/widget` | The phone page |
| `/download/lunch-tracker-extension.zip` | The Chrome extension, bundled into the server |
| `/v1/...` | The API (token-protected, except `POST /v1/pair`) |
| `/healthz` | Health check |

## Backups

Everything is in `/var/lib/lunch-tracker`: `data.json` (the current workweek of days) and `auth.json` (hashes of device tokens). Copy them anywhere. To restore, put them back (owned by `lunch-tracker`) and restart. Losing `auth.json` only means pairing your devices again, and the extension re-uploads its two weeks of history when it reconnects.

## Security notes

- The service runs as an unprivileged user with a strict systemd sandbox: it can write only its data folder, holds no capabilities, and is capped at 64 MB of memory.
- Tokens are random 32-byte values, and the server only stores their SHA-256 hashes. Pairing codes expire after 10 minutes, work once, and are cancelled after 5 wrong guesses.
- Only the guide page, the phone page shell, the extension download, pairing and `/healthz` are public. The phone page shell contains no data. Everything else needs a token.
- Pages are served with a strict Content-Security-Policy (no inline or third-party scripts).
- The server never contacts HRMS or anything else. It only stores what your own devices send it.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `deploy.sh`: *"set LUNCH_HOST"* | Pass your ssh alias: `LUNCH_HOST=myvps deploy/deploy.sh`. |
| `deploy.sh`: *"uncommitted changes"* | Commit first, or `ALLOW_DIRTY=1` for a one-off test. |
| Service won't start | `sudo journalctl -u lunch-tracker -n 50` |
| `enable-domain.sh`: *"resolves to …"* | The A record isn't pointing at this server yet (or hasn't propagated). |
| Extension: *"Chrome permission … was not granted"* | Click **Connect** again and choose **Allow**. |
| Extension: *"pairing code is wrong or expired"* | Codes last 10 minutes and work once; run `pair` again. |
| Phone page keeps asking to pair | The token was revoked or the browser's site data was cleared. Pair again. |
| Dates are a day off in the evening | Set `LUNCH_TZ` in `/etc/lunch-tracker/env` and restart. |
| 502 from nginx | The service isn't running: `systemctl status lunch-tracker`. |
| Guide page unstyled, images broken, phone page blank (path setup) | Your site has a regex rule for static files (`location ~* \.(css\|js\|png)$`) that wins over a plain prefix. Use `location ^~ /api/lunch/` as in `deploy/nginx-location.conf`. |
