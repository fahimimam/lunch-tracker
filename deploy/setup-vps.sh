#!/usr/bin/env bash
# One-time (idempotent) server setup for Lunch Tracker. Run ON the server after the first deploy:
#   sudo bash /opt/lunch-tracker/deploy/setup-vps.sh
#   sudo IMPORT_DATA=/path/to/old/data.json bash /opt/lunch-tracker/deploy/setup-vps.sh   # bring existing days along
#
# Creates the unprivileged "lunch-tracker" user, the data directory
# /var/lib/lunch-tracker, the optional settings file /etc/lunch-tracker/env,
# the systemd unit, and the helper `lunch-tracker-ctl` (runs the CLI as the
# service user: `sudo lunch-tracker-ctl pair`). It does NOT touch nginx; see
# enable-domain.sh (own subdomain) or nginx-location.conf (path on an existing site).
#
# Undo:
#   systemctl disable --now lunch-tracker
#   rm /etc/systemd/system/lunch-tracker.service /usr/local/sbin/lunch-tracker-ctl && systemctl daemon-reload
#   rm -rf /etc/lunch-tracker /var/lib/lunch-tracker /opt/lunch-tracker; userdel lunch-tracker
set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "run with sudo"; exit 1; }
D=/opt/lunch-tracker/deploy
DATA=/var/lib/lunch-tracker
UNIT=/etc/systemd/system/lunch-tracker.service
STAMP="$(date +%F)"
[ -x /opt/lunch-tracker/bin/lunch-tracker ] || { echo "!! /opt/lunch-tracker/bin/lunch-tracker missing; run deploy/deploy.sh first"; exit 1; }

echo "==> user lunch-tracker (no login, no password)"
if ! id lunch-tracker >/dev/null 2>&1; then
  useradd --system --home-dir "$DATA" --no-create-home --shell /usr/sbin/nologin lunch-tracker
fi

echo "==> data directory $DATA"
install -d -m 750 -o lunch-tracker -g lunch-tracker "$DATA"
if [ -n "${IMPORT_DATA:-}" ]; then
  if [ -s "$DATA/data.json" ]; then
    echo "   $DATA/data.json already exists; not importing (move it away first to re-import)"
  else
    install -m 640 -o lunch-tracker -g lunch-tracker "$IMPORT_DATA" "$DATA/data.json"
    echo "   imported $IMPORT_DATA"
  fi
fi

echo "==> settings file /etc/lunch-tracker/env (optional overrides, e.g. LUNCH_TZ, LUNCH_BASE_PATH)"
install -d -m 750 -o root -g lunch-tracker /etc/lunch-tracker
[ -f /etc/lunch-tracker/env ] || install -m 640 -o root -g lunch-tracker /dev/null /etc/lunch-tracker/env

echo "==> helper: lunch-tracker-ctl"
cat > /usr/local/sbin/lunch-tracker-ctl <<'EOF'
#!/bin/sh
# Run the Lunch Tracker CLI as the service user, e.g.: sudo lunch-tracker-ctl pair | devices | revoke <id>
set -a; [ -r /etc/lunch-tracker/env ] && . /etc/lunch-tracker/env; set +a
exec runuser -u lunch-tracker -- env LUNCH_DATA_DIR=/var/lib/lunch-tracker /opt/lunch-tracker/bin/lunch-tracker "$@"
EOF
chmod 755 /usr/local/sbin/lunch-tracker-ctl

echo "==> systemd unit"
if [ -f "$UNIT" ] && ! cmp -s "$D/lunch-tracker.service" "$UNIT"; then
  cp "$UNIT" "$UNIT.bak.$STAMP"
  echo "   previous unit saved as $UNIT.bak.$STAMP"
fi
install -m 644 "$D/lunch-tracker.service" "$UNIT"
systemctl daemon-reload
systemctl enable lunch-tracker >/dev/null
systemctl restart lunch-tracker

echo "==> health"
for _ in $(seq 1 20); do curl -sf http://127.0.0.1:5000/healthz && echo && break; sleep 0.5; done
systemctl --no-pager --lines=5 status lunch-tracker || true
echo
echo "Next: publish it over HTTPS (enable-domain.sh, or nginx-location.conf on an existing site),"
echo "then pair a device:  sudo lunch-tracker-ctl pair"
