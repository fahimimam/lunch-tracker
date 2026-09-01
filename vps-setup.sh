#!/bin/bash
# ----------------------------------------------------------------------------
# One-time VPS setup for non-interactive deploys of lunch-tracker.
#
# Installs /etc/sudoers.d/lunch-tracker-deploy so the fahimimam user can
# run the EXACT commands deploy.sh needs without a password prompt.
# Anything else still requires sudo authentication.
#
# Run this ONCE on the VPS as a user with sudo rights (typically fahimimam
# itself, after the first password prompt):
#
#     ssh fahimimam@103.42.5.178
#     sudo bash vps-setup.sh
#
# Safe to re-run: it overwrites the file in place and re-validates.
# ----------------------------------------------------------------------------

set -e

RULE_FILE="/etc/sudoers.d/lunch-tracker-deploy"
VPS_USER="fahimimam"
SERVICE_NAME="lunch-tracker.service"

# The rule grants passwordless sudo for these commands ONLY:
#   - install the new binary
#   - restart the lunch-tracker service (and only that one)
#   - read the service's status
#   - delete the staged binary in /tmp
# Everything else still requires fahimimam to type a password.
RULE_CONTENT="${VPS_USER} ALL=(root) NOPASSWD: \\
    /usr/bin/install -m 0755 /tmp/lunch-tracker.linux.new /usr/local/bin/lunch-tracker, \\
    /bin/systemctl restart ${SERVICE_NAME}, \\
    /bin/systemctl status ${SERVICE_NAME}, \\
    /bin/rm -f /tmp/lunch-tracker.linux.new"

if [[ $EUID -ne 0 ]]; then
    echo "❌ Please run with sudo: sudo bash $0" >&2
    exit 1
fi

echo "🔧 Writing sudoers rule to $RULE_FILE..."
echo "$RULE_CONTENT" > "$RULE_FILE"
chmod 0440 "$RULE_FILE"
# Ensure the file is owned by root even if invoked through sudo.
chown root:root "$RULE_FILE"

echo "✅ Validating sudoers syntax with visudo -c..."
if ! visudo -c -f "$RULE_FILE" > /dev/null; then
    echo "❌ Sudoers file failed validation; removing it to leave the system clean." >&2
    rm -f "$RULE_FILE"
    exit 1
fi

echo ""
echo "� Smoke test (run as $VPS_USER without a password prompt)..."
sudo -u "$VPS_USER" sudo -n systemctl status "$SERVICE_NAME" --no-pager | head -n 5

echo ""
echo "✅ Setup complete. ./deploy.sh can now restart $SERVICE_NAME non-interactively."