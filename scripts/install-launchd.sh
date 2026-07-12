#!/bin/bash
# Install (or reinstall) the ReadAloud TTS server as an ON-DEMAND macOS
# LaunchAgent: launchd owns the 127.0.0.1:8788 socket and starts the server only
# when a request arrives; the server self-exits after an idle window to free its
# ~1 GB of RAM, and launchd re-activates it on the next request. No terminal or
# chat needed, and nothing runs while idle.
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

# Fill the template's path placeholders and write the real plist. Strip ONLY
# the top "do not install directly" reference block (its <!-- / --> sit alone at
# column 0); the informative inline comments start indented, so ^<!--/^--> won't
# match them and they're kept. (A blanket /<!--/,/-->/d mishandles single-line
# comments and would delete to EOF.)
sed -e "s#@RUN_SERVER_SH@#$RUN_SERVER_SH#g" \
    -e "s#@REPO@#$REPO#g" \
    -e "s#@LOG@#$LOG#g" \
    -e "/^<!--/,/^-->/d" \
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
# NO kickstart: this is socket-activated. Bootstrapping registers launchd's
# listening socket; the server starts on the first real request.

echo "Installed $LABEL (on-demand / socket-activated)."
echo "  plist:  $PLIST"
echo "  log:    $LOG"
echo

# Trigger activation once to confirm the socket + on-demand launch work: the
# first request makes launchd start the server (cold start includes model load).
printf "Triggering on-demand start (first request may take a few seconds) "
for _ in $(seq 1 90); do
  if curl -s -o /dev/null --max-time 3 http://127.0.0.1:8788/voices 2>/dev/null; then
    echo "— server responded. On-demand start works."
    exit 0
  fi
  printf "."
  sleep 1
done
echo
echo "warning: server did not respond within 90s. Check the log:" >&2
echo "  tail -f $LOG" >&2
exit 1
