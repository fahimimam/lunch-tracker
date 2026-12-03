#!/usr/bin/env bash
# Regression test for deploy/nginx-location.conf (run in CI; needs nginx, python3, curl).
#
# Reproduces a typical existing site: a static-file regex location
# (`location ~* \.(css|js|png)$`) next to our /api/lunch/ prefix. Every
# asset under /api/lunch/ must still reach the app, not the site's files.
# Without `^~` in the snippet the regex wins and these return 404.
#
#   deploy/test-nginx-location.sh [snippet]   # default: deploy/nginx-location.conf
set -euo pipefail
SNIPPET="${1:-$(dirname "$0")/nginx-location.conf}"
SNIPPET="$(cd "$(dirname "$SNIPPET")" && pwd)/$(basename "$SNIPPET")"  # nginx include needs an absolute path
TMP="$(mktemp -d)"
UP=""
NG=""
cleanup() {
  local rc=$?  # keep the test's result; stopping the helpers must not change it
  if [ -n "$NG" ]; then kill "$NG" 2>/dev/null || true; wait "$NG" 2>/dev/null || true; fi
  if [ -n "$UP" ]; then kill "$UP" 2>/dev/null || true; wait "$UP" 2>/dev/null || true; fi
  rm -rf "$TMP"
  exit "$rc"
}
trap cleanup EXIT

# Fake Lunch Tracker on :5000 that answers every path with "app:<path>".
cat > "$TMP/app.py" <<'PY'
import http.server
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        body = ("app:" + self.path).encode()
        self.send_response(200); self.send_header("Content-Length", str(len(body))); self.end_headers()
        self.wfile.write(body)
    def log_message(self, *a): pass
http.server.ThreadingHTTPServer(("127.0.0.1", 5000), H).serve_forever()
PY
python3 "$TMP/app.py" &
UP=$!
for _ in $(seq 1 50); do curl -sf -o /dev/null http://127.0.0.1:5000/ && break; sleep 0.1; done
curl -sf -o /dev/null http://127.0.0.1:5000/ || { echo "fake app did not start (port 5000 busy?)"; exit 1; }

chmod 755 "$TMP"   # nginx workers may run as another user
mkdir -p "$TMP/www" "$TMP/logs"
echo "site" > "$TMP/www/index.html"
cat > "$TMP/nginx.conf" <<EOF
worker_processes 1;
pid $TMP/nginx.pid;
error_log $TMP/logs/error.log;
events {}
http {
  access_log off;
  client_body_temp_path $TMP/body; proxy_temp_path $TMP/proxy;
  fastcgi_temp_path $TMP/fcgi; uwsgi_temp_path $TMP/uwsgi; scgi_temp_path $TMP/scgi;
  server {
    listen 127.0.0.1:8099;
    root $TMP/www;
    include $SNIPPET;
    # What a typical static site (e.g. Hugo) has:
    location ~* \.(jpg|jpeg|png|gif|ico|css|js|svg|woff|woff2|ttf|eot)\$ { expires 1y; }
    location / { try_files \$uri \$uri/ =404; }
  }
}
EOF
nginx -t -e "$TMP/logs/error.log" -c "$TMP/nginx.conf" -p "$TMP" 2>&1 | tail -1
nginx -e "$TMP/logs/error.log" -c "$TMP/nginx.conf" -p "$TMP" -g 'daemon off;' &
NG=$!
for _ in $(seq 1 20); do curl -sf -o /dev/null http://127.0.0.1:8099/ && break; sleep 0.2; done

fail=0
for p in /api/lunch/ /api/lunch/guide/guide.css /api/lunch/guide/shot-popup.png /api/lunch/widget/app.js /api/lunch/widget/icon-192.png; do
  got="$(curl -s "http://127.0.0.1:8099$p")"
  if [ "$got" = "app:$p" ]; then echo "ok    $p"; else echo "FAIL  $p -> ${got:0:40}"; fail=1; fi
done
# The site's own assets must still be handled by the site, never the app.
got="$(curl -s http://127.0.0.1:8099/missing.css)"
if [ "${got:0:4}" != "app:" ]; then echo "ok    /missing.css stays with the site"; else echo "FAIL  site assets now reach the app"; fail=1; fi
exit $fail
