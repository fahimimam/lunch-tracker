#!/bin/bash
# End-to-end test: loads extension/ into Chromium for Testing (Playwright cache),
# maps pathaohr.live to a local fake HRMS page over HTTPS, runs the real Go
# server locally for the sync / phone-page checks, and drives it all via CDP.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"; ROOT="$(cd "$HERE/../.." && pwd)"
CH="$(ls -d "$HOME"/Library/Caches/ms-playwright/chromium-*/chrome-mac-*/"Google Chrome for Testing.app"/Contents/MacOS/"Google Chrome for Testing" 2>/dev/null | tail -1)"
[ -x "$CH" ] || { echo "Chromium for Testing not found in the Playwright cache (npx playwright install chromium)"; exit 1; }
TMP="$(mktemp -d)"; SRV=""
trap '[ -n "$SRV" ] && kill $SRV 2>/dev/null; rm -rf "$TMP"' EXIT

openssl req -x509 -newkey rsa:2048 -nodes -keyout "$TMP/key.pem" -out "$TMP/cert.pem" -days 1 \
  -subj "/CN=pathaohr.live" -addext "subjectAltName=DNS:pathaohr.live" 2>/dev/null
python3 "$HERE/serve.py" "$HERE/www" "$TMP/cert.pem" "$TMP/key.pem" & SRV=$!

# The server under test, built from this checkout.
(cd "$ROOT" && go build -o "$TMP/lunch-tracker" ./server/cmd/lunch-tracker)

# Copy of the extension with the local test server pre-granted, so pairing
# doesn't stop at Chrome's permission prompt (which needs a real click).
cp -R "$ROOT/extension" "$TMP/ext"
python3 - "$TMP/ext/manifest.json" <<'PY'
import json, sys
p = sys.argv[1]; m = json.load(open(p))
m["host_permissions"].append("http://127.0.0.1/*")
json.dump(m, open(p, "w"), indent=2)
PY

sleep 0.5
LT_BIN="$TMP/lunch-tracker" LT_DATA="$TMP/server-data" \
  node "$HERE/e2e.mjs" "$CH" "$TMP/ext" "${E2E_OUT:-$TMP}"
