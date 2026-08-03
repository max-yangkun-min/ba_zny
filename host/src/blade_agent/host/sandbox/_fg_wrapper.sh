#!/bin/sh
# Foreground command wrapper for `docker exec`.
# Usage: _fg_wrapper.sh <execution_id> <cwd> [shell_flag] [control_prefix]
# The command to run must be pre-written to $BG_ROOT/<execution_id>/cmd.sh.
#
# Split from _bg_wrapper.sh: the two have opposite contracts and used to share
# one script by coincidence. Foreground execution needs stdout to flow back
# through the exec stream, emits a control line carrying the pgid so the host
# can cancel precisely, and polls a `cancel` marker. Background execution
# redirects into a log file and reports through result.json instead.
#
# Responsibilities (and nothing more):
#   1. setsid — isolate user command in its own process group
#   2. Emit the control line with the pgid, then write pgid to disk
#   3. Honour the host-owned `cancel` marker
#   4. Write exitcode; stdout/stderr flow through the exec stream to the host

set -eu

BG_ROOT=${BLADE_BG_ROOT:-/var/blade/bg}
BG_ID="$1"
CWD="$2"
SHELL_FLAG="${3:--lc}"
CONTROL_PREFIX="${4:-}"
case "$SHELL_FLAG" in
  -c|-lc) ;;
  *) exit 2 ;;
esac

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
setsid sh -c '
  if [ -n "$1" ]; then
    printf "%s%s\n" "$1" "$$"
  fi
  shift
  echo $$ > "'"$BG_DIR"'/pgid" &&
  if [ -e "'"$BG_DIR"'/cancel" ]; then
    exit 143
  fi
  exec '"$UNBUF"' bash '"$SHELL_FLAG"' "$(cat "'"$CMD_FILE"'")"
' blade-wrapper "$CONTROL_PREFIX" &
CHILD=$!

terminate_child() {
  kill -TERM "-$CHILD" 2>/dev/null || return 0
  sleep 0.1
  kill -KILL "-$CHILD" 2>/dev/null || true
}

handle_cancel_signal() {
  terminate_child
  echo 143 > "$BG_DIR/exitcode" 2>/dev/null || true
  exit 143
}
trap handle_cancel_signal TERM INT

# Keep enforcing the host-owned cancellation marker after launch.  The Docker
# output consumer may itself be cancelled before it receives the control line,
# so the wrapper must not rely on the host learning CHILD/PGID in time.
monitor_cancel() {
  while kill -0 "$CHILD" 2>/dev/null; do
    if [ -e "$BG_DIR/cancel" ]; then
      terminate_child
      return 0
    fi
    sleep 0.05
  done
}
monitor_cancel &
CANCEL_MONITOR=$!

set +e
wait "$CHILD" 2>/dev/null
EXIT_CODE=$?
kill "$CANCEL_MONITOR" 2>/dev/null || true
wait "$CANCEL_MONITOR" 2>/dev/null || true
set -e
echo "$EXIT_CODE" > "$BG_DIR/exitcode"
exit "$EXIT_CODE"
