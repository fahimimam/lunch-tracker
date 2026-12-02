#!/bin/bash
# End-to-end test: loads extension/ into Chromium for Testing (Playwright cache),
# maps pathaohr.live to a local fake HRMS page over HTTPS, drives it via CDP.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"; ROOT="$(cd "$HERE/../.." && pwd)"
CH="$(ls -d "$HOME"/Library/Caches/ms-playwright/chromium-*/chrome-mac-*/"Google Chrome for Testing.app"/Contents/MacOS/"Google Chrome for Testing" 2>/dev/null | tail -1)"
[ -x "$CH" ] || { echo "Chromium for Testing not found in the Playwright cache"; exit 1; }
TMP="$(mktemp -d)"; trap 'kill $SRV 2>/dev/null; rm -rf "$TMP"' EXIT
openssl req -x509 -newkey rsa:2048 -nodes -keyout "$TMP/key.pem" -out "$TMP/cert.pem" -days 1 \
  -subj "/CN=pathaohr.live" -addext "subjectAltName=DNS:pathaohr.live" 2>/dev/null
python3 "$HERE/serve.py" "$HERE/www" "$TMP/cert.pem" "$TMP/key.pem" & SRV=$!
sleep 0.8
node "$HERE/e2e.mjs" "$CH" "$ROOT/extension" "${E2E_OUT:-$TMP}"
