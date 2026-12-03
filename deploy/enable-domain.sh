#!/usr/bin/env bash
# Publish Lunch Tracker on its own (sub)domain over HTTPS with nginx + Let's Encrypt. Run ON the server:
#   sudo bash /opt/lunch-tracker/deploy/enable-domain.sh lunch.example.com
#
# Prerequisites: nginx and certbot (python3-certbot-nginx) installed, an A/AAAA
# record for the domain pointing at this server, ports 80/443 open, and
# setup-vps.sh already run. The site is never served over plain HTTP: the
# certificate is issued first (phase 1), then the HTTPS site is enabled (phase 2).
#
# Already have an HTTPS site and prefer a path on it (https://example.com/api/lunch/)?
# Don't run this; add deploy/nginx-location.conf to that site instead.
#
# Undo:  rm /etc/nginx/sites-enabled/lunch-tracker /etc/nginx/sites-available/lunch-tracker
#        nginx -t && systemctl reload nginx;  certbot delete --cert-name <domain>
set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "run with sudo"; exit 1; }
DOMAIN="${1:?usage: enable-domain.sh <domain>}"
[[ "$DOMAIN" =~ ^[a-z0-9.-]+$ ]] || { echo "bad domain"; exit 1; }
D=/opt/lunch-tracker/deploy
SITE=/etc/nginx/sites-available/lunch-tracker
STAMP="$(date +%F)"

command -v nginx >/dev/null || { echo "!! nginx is not installed"; exit 1; }
command -v certbot >/dev/null || { echo "!! certbot is not installed (apt install certbot python3-certbot-nginx)"; exit 1; }
curl -sf -o /dev/null http://127.0.0.1:5000/healthz || { echo "!! lunch-tracker is not running; run setup-vps.sh first"; exit 1; }
MYIPS=" $(hostname -I) "
DNS="$(getent ahostsv4 "$DOMAIN" | awk 'NR==1{print $1}')"
[[ -n "$DNS" && "$MYIPS" == *" $DNS "* ]] || {
  echo "!! $DOMAIN resolves to '${DNS:-nothing}', this server is$MYIPS. Add the A record first."; exit 1; }

nginx_apply() {
  if nginx -t; then systemctl reload nginx; else
    echo "!! nginx -t failed, rolling back"; rm -f /etc/nginx/sites-enabled/lunch-tracker
    [ -f "$SITE.bak.$STAMP" ] && cp "$SITE.bak.$STAMP" "$SITE" && ln -sf "$SITE" /etc/nginx/sites-enabled/lunch-tracker
    nginx -t && systemctl reload nginx
    exit 1
  fi
}

[ -f "$SITE" ] && cp "$SITE" "$SITE.bak.$STAMP"

if [ ! -f "/etc/letsencrypt/live/$DOMAIN/fullchain.pem" ]; then
  echo "==> phase 1: HTTP block that only answers ACME challenges, then issue the certificate"
  cat > "$SITE" <<EOF
server {
    listen 80;
    listen [::]:80;
    server_name $DOMAIN;
    location / { return 404; }
}
EOF
  ln -sf "$SITE" /etc/nginx/sites-enabled/lunch-tracker
  nginx_apply
  certbot certonly --nginx -d "$DOMAIN" --non-interactive --agree-tos --register-unsafely-without-email \
    --keep-until-expiring --key-type ecdsa
fi

echo "==> phase 2: HTTPS site"
sed "s/__DOMAIN__/$DOMAIN/g" "$D/nginx-site.conf.tmpl" > "$SITE"
ln -sf "$SITE" /etc/nginx/sites-enabled/lunch-tracker
nginx_apply
sleep 1
curl -sf -o /dev/null -w "https://$DOMAIN/healthz -> %{http_code}\n" --resolve "$DOMAIN:443:127.0.0.1" "https://$DOMAIN/healthz"
echo "Done: https://$DOMAIN/api/lunch/  (server URL for the extension: https://$DOMAIN/api/lunch)"
