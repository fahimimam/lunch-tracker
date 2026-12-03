#!/usr/bin/env bash
# Build the Lunch Tracker server on this machine and ship it to your server.
#
#   LUNCH_HOST=myvps deploy/deploy.sh      # an ssh alias with key login + passwordless sudo
#
# First deploy only, afterwards run the one-time setup on the server:
#   ssh myvps 'sudo bash /opt/lunch-tracker/deploy/setup-vps.sh'
#
# What it does: refuses uncommitted code, runs the tests, cross-compiles
# for the server's architecture, uploads to /opt/lunch-tracker/bin as
# a .new file, swaps it in, restarts, and waits for /healthz.
set -euo pipefail

HOST="${LUNCH_HOST:?set LUNCH_HOST to the ssh alias of your server, e.g. LUNCH_HOST=myvps deploy/deploy.sh}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
VERSION="$(git -C "$ROOT" describe --tags --always --dirty 2>/dev/null || echo dev)"
if [[ "$VERSION" == *-dirty && "${ALLOW_DIRTY:-0}" != 1 ]]; then
  echo "!! uncommitted changes; commit first (or ALLOW_DIRTY=1 deploy/deploy.sh)"
  git -C "$ROOT" status --short
  exit 1
fi
SSH=(ssh -o BatchMode=yes -o ConnectTimeout=5 "$HOST")
RSYNC=(rsync -az -e "ssh -o BatchMode=yes -o ConnectTimeout=5" --rsync-path="sudo rsync")

case "$("${SSH[@]}" uname -m)" in
  x86_64) ARCH=amd64 ;;
  aarch64 | arm64) ARCH=arm64 ;;
  *) echo "!! unknown server architecture"; exit 1 ;;
esac

echo "==> test + build (linux/$ARCH, $VERSION)"
OUT="$(mktemp -d)"
trap 'rm -rf "$OUT"' EXIT
(cd "$ROOT" && go vet ./... && go test ./... >/dev/null &&
  CGO_ENABLED=0 GOOS=linux GOARCH="$ARCH" \
    go build -trimpath -ldflags "-s -w -X main.version=$VERSION" -o "$OUT/lunch-tracker" ./server/cmd/lunch-tracker)

echo "==> upload"
"${SSH[@]}" 'sudo install -d -m 755 /opt/lunch-tracker/bin /opt/lunch-tracker/deploy'
"${RSYNC[@]}" "$OUT/lunch-tracker" "$HOST:/opt/lunch-tracker/bin/lunch-tracker.new"
"${RSYNC[@]}" --delete "$ROOT/deploy/" "$HOST:/opt/lunch-tracker/deploy/"

echo "==> restart"
"${SSH[@]}" 'set -e
  sudo chmod 755 /opt/lunch-tracker/bin/lunch-tracker.new
  sudo mv /opt/lunch-tracker/bin/lunch-tracker.new /opt/lunch-tracker/bin/lunch-tracker
  if systemctl is-enabled lunch-tracker >/dev/null 2>&1 && grep -q /opt/lunch-tracker/bin /etc/systemd/system/lunch-tracker.service; then
    sudo systemctl restart lunch-tracker
    for _ in $(seq 1 20); do curl -sf http://127.0.0.1:5000/healthz && echo && exit 0; sleep 0.5; done
    echo "!! lunch-tracker did not become healthy"; sudo journalctl -u lunch-tracker -n 30 --no-pager; exit 1
  else
    echo "Uploaded. First deploy: now run on the server:  sudo bash /opt/lunch-tracker/deploy/setup-vps.sh"
  fi'
