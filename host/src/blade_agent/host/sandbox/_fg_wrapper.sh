#!/bin/sh
# Usage: _fg_wrapper.sh <execution_id> <cwd> [shell_flag] [control_prefix]
# The command to run must be pre-written to $BG_ROOT/<execution_id>/cmd.sh.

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
