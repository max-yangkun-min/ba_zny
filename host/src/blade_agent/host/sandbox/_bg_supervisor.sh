#!/bin/sh

set -eu

BG_ROOT=${BLADE_BG_ROOT:-/var/blade/bg}
LOG_PATH_PREFIX=${BLADE_BG_LOG_PATH_PREFIX:-/workspace/.agent/bg_logs}

usage() {
    printf '%s\n' "usage: $0 start <bg_id> <run_nonce> <cwd> <cmd> | stop <bg_id>" >&2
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
    started_at=$2
    ended_at=$3
    pid_value=$4
    pgid_value=$5
    exit_code_value=$6

    run_nonce_json=$(json_escape "$RUN_NONCE")
    status_json=$(json_escape "$status_name")
    log_path_json=$(json_escape "$LOGICAL_LOG_PATH")

    atomic_write_status "$(printf \
        '{"run_nonce":"%s","status":"%s","started_at":%s,"pid":%s,"pgid":%s,"exit_code":%s,"ended_at":%s,"log_path":"%s"}' \
        "$run_nonce_json" \
        "$status_json" \
        "$(json_number_or_null "$started_at")" \
        "$(json_number_or_null "$pid_value")" \
        "$(json_number_or_null "$pgid_value")" \
        "$(json_number_or_null "$exit_code_value")" \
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
        write_status "failed" "$STARTED_AT" "$(now_epoch)" "${USER_PID:-__null__}" "${USER_PGID:-__null__}" "__null__"
    fi
    if [ -n "$USER_PGID" ]; then
        kill_group TERM "$USER_PGID"
    fi
}

start_main() {
    [ "$#" -eq 5 ] || usage

    BG_ID=$2
    RUN_NONCE=$3
    WORK_DIR=$4
    USER_CMD=$5
    BG_DIR=$BG_ROOT/$BG_ID
    LOGICAL_LOG_PATH=$LOG_PATH_PREFIX/$BG_ID/log
    STARTED_AT=$(now_epoch)

    mkdir -p "$BG_DIR"
    write_status "starting" "$STARTED_AT" "__null__" "__null__" "__null__" "__null__"

    trap 'handle_signal TERM' TERM
    trap 'handle_signal INT' INT
    trap 'handle_signal HUP' HUP

    cd "$WORK_DIR"
    : >"$BG_DIR/log"
    # 与前台 Bash 保持 shell 一致：前台在 docker.py 里用 `bash -c`，这里
    # 也用 bash。sandbox 镜像保证自带 bash；若缺失属于镜像问题不在本层
    # 兜底。supervisor 脚本本身仍是 POSIX sh（shebang #!/bin/sh）。
    setsid bash -c "$USER_CMD" >"$BG_DIR/log" 2>&1 &
    USER_PID=$!
    USER_PGID=$USER_PID

    printf '%s\n' "$USER_PID" >"$BG_DIR/pid"
    printf '%s\n' "$USER_PGID" >"$BG_DIR/pgid"
    write_status "running" "$STARTED_AT" "__null__" "$USER_PID" "$USER_PGID" "__null__"

    set +e
    wait "$USER_PID"
    exit_code=$?
    set -e

    final_status="done"
    if [ "$exit_code" -ne 0 ] || [ -n "$forwarded_signal" ]; then
        final_status="failed"
    fi
    write_status "$final_status" "$STARTED_AT" "$(now_epoch)" "$USER_PID" "$USER_PGID" "$exit_code"
}

stop_main() {
    [ "$#" -eq 2 ] || usage

    BG_ID=$2
    BG_DIR=$BG_ROOT/$BG_ID
    PGID_FILE=$BG_DIR/pgid

    if [ ! -f "$PGID_FILE" ]; then
        exit 0
    fi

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
