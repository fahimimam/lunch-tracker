#!/bin/bash
set -e

# ----------------------------------------------------------------------------
# Deploy the lunch-tracker Go binary to the VPS, restart the systemd service,
# and verify /healthz comes back up. Mirrors the structure of
# ~/go/src/github.com/fahimimam/portfolio/deploy.sh so both projects feel
# the same in the terminal.
#
# Usage:  ./deploy.sh
#
# Prerequisites (one-time VPS setup, see vps-setup.sh):
#   * /etc/sudoers.d/lunch-tracker-deploy grants fahimimam NOPASSWD sudo
#     for the exact commands this script runs. Without it, sudo prompts
#     for a password and the non-interactive ssh call fails with
#     "sudo: a terminal is required to read the password".
#
# Tested on macOS host -> Ubuntu VPS.
# ----------------------------------------------------------------------------

# Configuration — matches portfolio/deploy.sh style.
VPS_USER="fahimimam"
VPS_HOST="103.42.5.178"
REMOTE_TMP="/tmp/lunch-tracker.linux.new"
REMOTE_BIN="/usr/local/bin/lunch-tracker"
SERVICE_NAME="lunch-tracker.service"
HEALTH_URL="https://fahimimam.sytes.net/healthz"

# Host-side artifacts.
LOCAL_BIN="lunch-tracker.linux"
PROJECT_DIR="$(cd "$(dirname "$0")" && pwd)"

echo "🔨 Cross-compiling lunch-tracker (linux/amd64)..."
cd "$PROJECT_DIR"
# Build the package directory, not a single file: widget.go uses
# //go:embed widget.go.tmpl, and embedding only works when the embed
# directive's source file is compiled in the same `go build` invocation.
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags="-s -w -X main.version=$(git describe --tags --always --dirty 2>/dev/null || echo dev)" -o "$LOCAL_BIN" ./server/cmd/lunch-tracker

echo ""
echo "📊 Build stats:"
ls -lh "$LOCAL_BIN"
echo "Records currently in data.json: $(jq 'length' data.json 2>/dev/null || echo 'n/a')"
echo ""

read -p "Deploy to $VPS_USER@$VPS_HOST and restart $SERVICE_NAME? (y/n) " -n 1 -r
echo
if [[ ! $REPLY =~ ^[Yy]$ ]]; then
    echo "❌ Deployment cancelled"
    rm -f "$LOCAL_BIN"
    exit 1
fi

echo ""
echo "🚀 Uploading binary..."
scp "$LOCAL_BIN" "$VPS_USER@$VPS_HOST:$REMOTE_TMP"

echo "🔧 Installing and restarting $SERVICE_NAME..."
# The remote block runs non-interactively (no `-t`). The
# /etc/sudoers.d/lunch-tracker-deploy rule installed by vps-setup.sh
# is what makes these sudo calls succeed without a TTY.
ssh "$VPS_USER@$VPS_HOST" "
    set -e
    sudo install -m 0755 $REMOTE_TMP $REMOTE_BIN
    sudo systemctl restart $SERVICE_NAME
    sudo systemctl status $SERVICE_NAME --no-pager | head -n 5
    rm -f $REMOTE_TMP
"

echo ""
echo "🩺 Health check..."
if curl -fsS "$HEALTH_URL" | jq -e '.ok == true' > /dev/null; then
    echo "✅ /healthz OK — service is live"
else
    echo "❌ /healthz failed — check: ssh $VPS_USER@$VPS_HOST 'sudo journalctl -u $SERVICE_NAME -n 80'"
    rm -f "$LOCAL_BIN"
    exit 1
fi

echo ""
echo "✅ Deployment complete!"
echo "🌐 Widget: https://fahimimam.sytes.net/api/lunch/widget"
echo "🌐 State:  https://fahimimam.sytes.net/api/lunch/state"

# Clean up the local cross-compiled binary now that it's safely on the VPS.
rm -f "$LOCAL_BIN"