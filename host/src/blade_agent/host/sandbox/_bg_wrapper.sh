#!/bin/sh
# Thin background task wrapper.
# Usage: _bg_wrapper.sh <bg_id> <cwd>
# The command to run must be pre-written to $BG_ROOT/<bg_id>/cmd.sh.
#
# Responsibilities (and nothing more):
#   1. setsid — isolate user command in its own process group
#   2. Write pgid — so host can kill the process group for stop
#   3. Write exitcode — so host can read it after stream closes
#   4. stdout/stderr flow through docker exec stream to the host

set -eu

BG_ROOT=${BLADE_BG_ROOT:-/var/blade/bg}
BG_ID="$1"
CWD="$2"

BG_DIR="$BG_ROOT/$BG_ID"
CMD_FILE="$BG_DIR/cmd.sh"

cd "$CWD" || exit 1

# Run user command in a new process group (setsid).
# The inner sh writes its own PID (which equals the new PGID) before exec.
# stdbuf forces line-buffered stdout/stderr so output appears promptly
# (without it, Python/Node in pipe mode use block buffering and logs stay
# empty until the buffer fills or the process exits).
UNBUF=""
if command -v stdbuf >/dev/null 2>&1; then
  UNBUF="stdbuf -oL -eL"
fi
setsid sh -c 'echo $$ > "'"$BG_DIR"'/pgid" && exec '"$UNBUF"' bash -lc "$(cat "'"$CMD_FILE"'")"' &
CHILD=$!
wait "$CHILD" 2>/dev/null
EXIT_CODE=$?
echo "$EXIT_CODE" > "$BG_DIR/exitcode"
exit "$EXIT_CODE"
