#!/bin/bash
# Install (or reinstall) the ReadAloud TTS server as a macOS LaunchAgent so it
# starts at login and stays running across crashes — no terminal or chat needed.
#
# Idempotent: safe to re-run after moving the checkout or editing the template.
#
#   scripts/install-launchd.sh
#
# Uninstall with scripts/uninstall-launchd.sh.
set -euo pipefail

LABEL="com.readaloud.server"
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RUN_SERVER_SH="$REPO/scripts/run-server.sh"
TEMPLATE="$REPO/scripts/$LABEL.plist.template"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG="$HOME/Library/Logs/readaloud-server.log"

if [ ! -x "$REPO/.venv/bin/python" ]; then
  echo "error: $REPO/.venv/bin/python not found. Create the venv and install" >&2
  echo "       requirements first (python3.12 -m venv .venv && .venv/bin/pip" >&2
  echo "       install -r requirements.txt)." >&2
  exit 1
fi

chmod +x "$RUN_SERVER_SH"
mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"

# Fill the template's path placeholders and write the real plist, dropping the
# template's "do not install directly" XML comment block from the output.
sed -e "s#@RUN_SERVER_SH@#$RUN_SERVER_SH#g" \
    -e "s#@REPO@#$REPO#g" \
    -e "s#@LOG@#$LOG#g" \
    -e "/<!--/,/-->/d" \
    "$TEMPLATE" > "$PLIST"

plutil -lint "$PLIST" >/dev/null

UID_NUM="$(id -u)"
DOMAIN="gui/$UID_NUM"

# Replace any existing instance. bootout returns before the unload finishes, so
# wait for the service to actually disappear before bootstrapping — otherwise
# bootstrap races it and fails with "5: Input/output error".
launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
for _ in $(seq 1 50); do
  launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1 || break
  sleep 0.1
done

# bootstrap can still briefly collide with the teardown; retry a few times.
for attempt in 1 2 3 4 5; do
  if launchctl bootstrap "$DOMAIN" "$PLIST" 2>/dev/null; then
    break
  fi
  if [ "$attempt" = 5 ]; then
    echo "error: launchctl bootstrap failed after retries." >&2
    echo "       Try: launchctl bootout $DOMAIN/$LABEL ; then re-run this script." >&2
    exit 1
  fi
  sleep 0.5
done
launchctl enable "$DOMAIN/$LABEL"
launchctl kickstart -p "$DOMAIN/$LABEL" >/dev/null 2>&1 || true

echo "Installed and started $LABEL."
echo "  plist:  $PLIST"
echo "  log:    $LOG"
echo

# Wait for the HTTP endpoint to answer so the user gets a clear success signal.
printf "Waiting for the server to respond on 127.0.0.1:8788 "
for _ in $(seq 1 60); do
  if curl -s -o /dev/null http://127.0.0.1:8788/voices 2>/dev/null; then
    echo "— ready."
    exit 0
  fi
  printf "."
  sleep 1
done
echo
echo "warning: server did not respond within 60s. Check the log:" >&2
echo "  tail -f $LOG" >&2
exit 1
