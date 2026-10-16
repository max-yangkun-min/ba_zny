#!/bin/sh
# Background task wrapper. MUST be started via `setsid` so that this script is
# the process-group leader: its pid, pgid and sid are all the same number.
# Usage: setsid _bg_wrapper.sh <bg_id> <run_nonce> <cwd> [shell_flag]
# The command text must be pre-written to $BLADE_BG_ROOT/<bg_id>/cmd.sh.

BG_ROOT=${BLADE_BG_ROOT:-/var/blade/bg}
BG_ID="$1"
RUN_NONCE="$2"
CWD="$3"
SHELL_FLAG="${4:--lc}"
case "$SHELL_FLAG" in
  -c|-lc) ;;
  *) exit 2 ;;
esac

BG_DIR="$BG_ROOT/$BG_ID"
CMD_FILE="$BG_DIR/cmd.sh"
LOG_FILE="$BG_DIR/combined.log"
RESULT_FILE="$BG_DIR/result.json"

CHILD=""
SIGNAL_FORWARDED=0

write_result() {
  printf '{"run_nonce":"%s","exit_code":%s,"signal_forwarded":%s,"ended_at":%s}\n' \
    "$RUN_NONCE" "$1" "$2" "$(date +%s)" > "$RESULT_FILE.tmp" 2>/dev/null &&
    mv "$RESULT_FILE.tmp" "$RESULT_FILE" 2>/dev/null
}

forward_term() {
  SIGNAL_FORWARDED=1
  trap '' TERM INT
  if [ -n "$CHILD" ]; then
    kill -TERM "$CHILD" 2>/dev/null || true
  fi
}
trap forward_term TERM INT

mkdir -p "$BG_DIR" 2>/dev/null || true
exec >>"$LOG_FILE" 2>&1

printf '%s' "$$" > "$BG_DIR/pgid.tmp" && mv "$BG_DIR/pgid.tmp" "$BG_DIR/pgid"

if ! cd "$CWD"; then
  printf '[wrapper] cwd not accessible: %s\n' "$CWD"
  write_result 1 false
  exit 1
fi

# No `ulimit -f` here. It caps every file the process writes, not just our log,
# so a task producing a large legitimate artifact would be killed by SIGXFSZ.
# Disk is bounded by the host-side per-container budget instead.
# stdbuf forces line buffering so logs appear promptly instead of waiting for a
# block-buffered runtime to flush.
UNBUF=""
if command -v stdbuf >/dev/null 2>&1; then
  UNBUF="stdbuf -oL -eL"
fi

sh -c 'exec '"$UNBUF"' bash '"$SHELL_FLAG"' "$(cat "'"$CMD_FILE"'")"' blade-bg &
CHILD=$!

# A caught signal makes `wait` return immediately even though the child is still
# alive. Publishing result.json at that point would let the host treat the stop
# as confirmed and skip its KILL escalation, reporting success while the process
# keeps running. So re-wait until the pid is really gone.
wait "$CHILD" 2>/dev/null
EXIT_CODE=$?
while kill -0 "$CHILD" 2>/dev/null; do
  wait "$CHILD" 2>/dev/null
  STATUS=$?
  if [ "$STATUS" -le 128 ]; then
    EXIT_CODE=$STATUS
  fi
done

FORWARDED=false
if [ "$SIGNAL_FORWARDED" -eq 1 ]; then
  FORWARDED=true
fi

write_result "$EXIT_CODE" "$FORWARDED"
exit "$EXIT_CODE"
