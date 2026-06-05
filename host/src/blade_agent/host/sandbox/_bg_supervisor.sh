#!/bin/sh

set -eu

BG_ROOT=${BLADE_BG_ROOT:-/var/blade/bg}
LOG_PATH_PREFIX=${BLADE_BG_LOG_PATH_PREFIX:-/root/智能助手工作空间/session/.agent/bg_tasks}

usage() {
    printf '%s\n' "usage: $0 start <bg_id> <run_nonce> <cwd> | stop <bg_id>" >&2
    exit 2
}

json_escape() {
    printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g'
}

now_epoch() {
    date '+%s'
}

json_number_or_null() {
    value=${1:-}
    if [ -z "$value" ] || [ "$value" = "__null__" ]; then
        printf 'null'
        return
    fi
    printf '%s' "$value"
}

atomic_write_status() {
    payload=$1
    tmp_path=$BG_DIR/status.json.tmp.$$
    printf '%s' "$payload" >"$tmp_path"
    mv -f "$tmp_path" "$BG_DIR/status.json"
}

write_status() {
    status_name=$1
    legacy_status_name=$2
    started_at=$3
    ended_at=$4
    pid_value=$5
    pgid_value=$6
    exit_code_value=$7

    run_nonce_json=$(json_escape "$RUN_NONCE")
    status_json=$(json_escape "$status_name")
    legacy_status_json=$(json_escape "$legacy_status_name")
    log_path_json=$(json_escape "$LOGICAL_LOG_PATH")

    atomic_write_status "$(printf \
        '{"run_nonce":"%s","status":"%s","legacy_status":"%s","started_at":%s,"pid":%s,"pgid":%s,"exit_code":%s,"ended_at":%s,"finished_at":%s,"log_path":"%s"}' \
        "$run_nonce_json" \
        "$status_json" \
        "$legacy_status_json" \
        "$(json_number_or_null "$started_at")" \
        "$(json_number_or_null "$pid_value")" \
        "$(json_number_or_null "$pgid_value")" \
        "$(json_number_or_null "$exit_code_value")" \
        "$(json_number_or_null "$ended_at")" \
        "$(json_number_or_null "$ended_at")" \
        "$log_path_json")"
}

kill_group() {
    signal_name=$1
    pgid_value=$2
    kill -"$signal_name" "-$pgid_value" 2>/dev/null || kill -s "$signal_name" -- "-$pgid_value" 2>/dev/null || true
}

group_alive() {
    pgid_value=$1
    kill -0 "-$pgid_value" 2>/dev/null || kill -0 -- "-$pgid_value" 2>/dev/null
}

forwarded_signal=""
USER_PID=""
USER_PGID=""
STARTED_AT=""
LOGICAL_LOG_PATH=""
BG_DIR=""
RUN_NONCE=""

handle_signal() {
    signal_name=$1
    forwarded_signal=$signal_name
    if [ -n "$STARTED_AT" ]; then
        write_status "cancelled" "failed" "$STARTED_AT" "$(now_epoch)" "${USER_PID:-__null__}" "${USER_PGID:-__null__}" "__null__"
    fi
    if [ -n "$USER_PGID" ]; then
        kill_group TERM "$USER_PGID"
    fi
}

start_main() {
    [ "$#" -eq 4 ] || usage

    BG_ID=$2
    RUN_NONCE=$3
    WORK_DIR=$4
    BG_DIR=$BG_ROOT/$BG_ID
    LOGICAL_LOG_PATH=$LOG_PATH_PREFIX/$BG_ID/combined.log
    STARTED_AT=$(now_epoch)
    CMD_PATH=$BG_DIR/cmd.sh

    mkdir -p "$BG_DIR"
    mkdir -p "$BG_DIR/artifacts"
    if [ ! -f "$CMD_PATH" ]; then
        printf '%s\n' "missing cmd.sh" >"$BG_DIR/stderr.log"
        : >"$BG_DIR/stdout.log"
        cp "$BG_DIR/stderr.log" "$BG_DIR/combined.log"
        write_status "failed" "failed" "$STARTED_AT" "$(now_epoch)" "__null__" "__null__" "127"
        printf '%s\n' 127 >"$BG_DIR/exitcode"
        exit 127
    fi
    printf '%s\n' "$STARTED_AT" >"$BG_DIR/started_at"
    write_status "starting" "running" "$STARTED_AT" "__null__" "__null__" "__null__" "__null__"

    trap 'handle_signal TERM' TERM
    trap 'handle_signal INT' INT
    trap 'handle_signal HUP' HUP

    cd "$WORK_DIR"
    : >"$BG_DIR/stdout.log"
    : >"$BG_DIR/stderr.log"
    : >"$BG_DIR/combined.log"
    setsid sh -c '
        if command -v stdbuf >/dev/null 2>&1; then
            exec env PYTHONUNBUFFERED=1 CI=1 stdbuf -oL -eL bash -lc '"'"'source "$1"'"'"' blade-bg "$1"
        fi
        exec env PYTHONUNBUFFERED=1 CI=1 bash -lc '"'"'source "$1"'"'"' blade-bg "$1"
    ' sh "$CMD_PATH" >"$BG_DIR/stdout.log" 2>"$BG_DIR/stderr.log" &
    USER_PID=$!
    USER_PGID=$USER_PID

    printf '%s\n' "$USER_PID" >"$BG_DIR/pid"
    printf '%s\n' "$USER_PGID" >"$BG_DIR/pgid"
    write_status "running" "running" "$STARTED_AT" "__null__" "$USER_PID" "$USER_PGID" "__null__"

    (
        while group_alive "$USER_PGID"; do
            now_epoch >"$BG_DIR/heartbeat"
            sleep 1
        done
    ) &
    HEARTBEAT_PID=$!
    (
        while group_alive "$USER_PGID"; do
            cat "$BG_DIR/stdout.log" "$BG_DIR/stderr.log" >"$BG_DIR/combined.log.tmp.$$"
            mv -f "$BG_DIR/combined.log.tmp.$$" "$BG_DIR/combined.log"
            sleep 1
        done
    ) &
    COMBINER_PID=$!

    set +e
    wait "$USER_PID"
    exit_code=$?
    set -e
    kill "$HEARTBEAT_PID" 2>/dev/null || true
    kill "$COMBINER_PID" 2>/dev/null || true
    wait "$HEARTBEAT_PID" 2>/dev/null || true
    wait "$COMBINER_PID" 2>/dev/null || true

    cat "$BG_DIR/stdout.log" "$BG_DIR/stderr.log" >"$BG_DIR/combined.log"
    printf '%s\n' "$exit_code" >"$BG_DIR/exitcode"
    FINISHED_AT=$(now_epoch)
    printf '%s\n' "$FINISHED_AT" >"$BG_DIR/finished_at"

    final_status="succeeded"
    legacy_status="done"
    if [ -f "$BG_DIR/stop_requested_at" ] || [ -n "$forwarded_signal" ]; then
        final_status="cancelled"
        legacy_status="failed"
    elif [ "$exit_code" -ne 0 ]; then
        final_status="failed"
        legacy_status="failed"
    fi
    write_status "$final_status" "$legacy_status" "$STARTED_AT" "$FINISHED_AT" "$USER_PID" "$USER_PGID" "$exit_code"
}

stop_main() {
    [ "$#" -eq 2 ] || usage

    BG_ID=$2
    BG_DIR=$BG_ROOT/$BG_ID
    PGID_FILE=$BG_DIR/pgid

    if [ ! -f "$PGID_FILE" ]; then
        exit 0
    fi

    now_epoch >"$BG_DIR/stop_requested_at"

    pgid_value=$(cat "$PGID_FILE")
    if [ -z "$pgid_value" ]; then
        exit 0
    fi

    kill_group TERM "$pgid_value"

    attempts=0
    while group_alive "$pgid_value"; do
        attempts=$((attempts + 1))
        if [ "$attempts" -ge 5 ]; then
            break
        fi
        sleep 1
    done

    if group_alive "$pgid_value"; then
        kill_group KILL "$pgid_value"
    fi
}

case "${1:-}" in
start)
    start_main "$@"
    ;;
stop)
    stop_main "$@"
    ;;
*)
    usage
    ;;
esac
