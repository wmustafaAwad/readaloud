#!/bin/bash
# Stop and remove the ReadAloud TTS server LaunchAgent.
#
#   scripts/uninstall-launchd.sh
set -euo pipefail

LABEL="com.readaloud.server"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
DOMAIN="gui/$(id -u)"

launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
rm -f "$PLIST"

echo "Removed $LABEL (the server is stopped and will no longer start at login)."
echo "Log left in place: $HOME/Library/Logs/readaloud-server.log"
