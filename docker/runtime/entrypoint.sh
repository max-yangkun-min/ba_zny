#!/usr/bin/env bash
set -Eeuo pipefail

if (($# > 0)); then
    exec "$@"
fi

readonly nginx_template="${BLADE_NGINX_TEMPLATE_PATH:-/app/docker/runtime/nginx.conf.template}"
readonly nginx_config="${BLADE_NGINX_CONFIG_PATH:-/etc/nginx/nginx.conf}"
readonly public_port="${BLADE_AGENT_PORT:-8020}"
readonly internal_port="${BLADE_AGENT_INTERNAL_PORT:-18020}"
readonly frontend_dist="${FRONTEND_DIST_DIR:-/app/web/apps/web/dist}"
# Swagger UI 静态资源不依赖任何进程状态，nginx 直接读盘（见 nginx.conf.template）。
readonly static_dir="${BLADE_AGENT_STATIC_DIR:-/app/server/src/blade_agent/server/static}"

readonly python_workers_raw="${BLADE_AGENT_PYTHON_WORKERS:-1}"

readonly spa_upstream="http://blade_agent_go"

readonly max_worker_restarts=5
readonly max_restart_delay=30
readonly worker_healthy_seconds=60

validate_port() {
    local name="$1"
    local value="$2"
    if [[ ! "$value" =~ ^[1-9][0-9]*$ ]] || ((value < 1 || value > 65535)); then
        echo "blade-agent entrypoint: $name must be an integer between 1 and 65535" >&2
        exit 64
    fi
}

validate_port BLADE_AGENT_PORT "$public_port"
validate_port BLADE_AGENT_INTERNAL_PORT "$internal_port"
if [[ ! "$python_workers_raw" =~ ^[1-9][0-9]*$ ]] || ((python_workers_raw > 16)); then
    echo "blade-agent entrypoint: BLADE_AGENT_PYTHON_WORKERS must be an integer between 1 and 16" >&2
    exit 64
fi
readonly python_workers="$python_workers_raw"

readonly max_http_worker_port=$((internal_port + 2 * (python_workers - 1)))
if ((max_http_worker_port > 65535)); then
    echo "blade-agent entrypoint: worker ports overflow the valid range" >&2
    exit 64
fi

readonly daemon_worker_port=$((internal_port - 1))
if ((daemon_worker_port < 1024)); then
    echo "blade-agent entrypoint: daemon worker port $daemon_worker_port is below 1024; raise BLADE_AGENT_INTERNAL_PORT" >&2
    exit 64
fi
if ((daemon_worker_port == public_port)); then
    echo "blade-agent entrypoint: daemon worker port $daemon_worker_port collides with BLADE_AGENT_PORT" >&2
    exit 64
fi
if ((daemon_worker_port == 18021)); then
    echo "blade-agent entrypoint: daemon worker port $daemon_worker_port collides with Go port 18021" >&2
    exit 64
fi
if [[ "$public_port" == "$internal_port" ]]; then
    echo "blade-agent entrypoint: public and internal ports must be different" >&2
    exit 64
fi
if [[ "$public_port" == "18021" ]] || [[ "$internal_port" == "18021" ]]; then
    echo "blade-agent entrypoint: public and internal ports must differ from Go port 18021" >&2
    exit 64
fi
if [[ ! -f "$nginx_template" ]]; then
    echo "blade-agent entrypoint: nginx template not found: $nginx_template" >&2
    exit 66
fi
if [[ "$frontend_dist" != /* ]] || [[ "$frontend_dist" =~ [\;\{\}\\\"\$] ]] || [[ "$frontend_dist" == *$'\n'* ]] || [[ "$frontend_dist" == *$'\r'* ]]; then
    echo "blade-agent entrypoint: FRONTEND_DIST_DIR must be a safe absolute path" >&2
    exit 64
fi
if [[ ! -f "$frontend_dist/index.html" ]]; then
    echo "blade-agent entrypoint: frontend index not found: $frontend_dist/index.html" >&2
    exit 66
fi
if [[ "$static_dir" != /* ]] || [[ "$static_dir" =~ [\;\{\}\\\"\$] ]] || [[ "$static_dir" == *$'\n'* ]] || [[ "$static_dir" == *$'\r'* ]]; then
    echo "blade-agent entrypoint: BLADE_AGENT_STATIC_DIR must be a safe absolute path" >&2
    exit 64
fi
if [[ ! -d "$static_dir" ]]; then
    echo "blade-agent entrypoint: static directory not found: $static_dir" >&2
    exit 66
fi

export BLADE_AGENT_PORT="$public_port"
export BLADE_AGENT_INTERNAL_PORT="$internal_port"
export FRONTEND_DIST_DIR="$frontend_dist"
export BLADE_AGENT_STATIC_DIR="$static_dir"
export BLADE_AGENT_SPA_UPSTREAM="$spa_upstream"
export BLADE_AGENT_PYTHON_WORKERS="$python_workers"
export BLADE_AGENT_DAEMON_WORKER_PORT="$daemon_worker_port"

http_worker_upstreams=""
for ((i = 0; i < python_workers; i++)); do
    http_worker_upstreams+="        server 127.0.0.1:$((internal_port + 2 * i));"$'\n'
done
export BLADE_AGENT_HTTP_WORKER_UPSTREAMS="${http_worker_upstreams%$'\n'}"

if ((python_workers == 1)); then
    export BLADE_AGENT_API_UPSTREAM="http://blade_agent_uvicorn"
    export BLADE_AGENT_SOCKET_UPSTREAM="http://127.0.0.1:18021"
    export BLADE_AGENT_DAEMON_UPSTREAM="http://blade_agent_uvicorn"
    export BLADE_AGENT_PYTHON_UPSTREAM="http://blade_agent_uvicorn"
else
    export BLADE_AGENT_API_UPSTREAM="http://blade_agent_http_workers"
    export BLADE_AGENT_SOCKET_UPSTREAM="http://127.0.0.1:18021"
    export BLADE_AGENT_DAEMON_UPSTREAM="http://blade_agent_daemon_worker"
    export BLADE_AGENT_PYTHON_UPSTREAM="http://blade_agent_http_workers"
fi
# The single quotes intentionally pass the variable names to envsubst.
# shellcheck disable=SC2016
envsubst '${BLADE_AGENT_PORT} ${BLADE_AGENT_INTERNAL_PORT} ${FRONTEND_DIST_DIR} ${BLADE_AGENT_STATIC_DIR} ${BLADE_AGENT_SPA_UPSTREAM} ${BLADE_AGENT_PYTHON_WORKERS} ${BLADE_AGENT_DAEMON_WORKER_PORT} ${BLADE_AGENT_HTTP_WORKER_UPSTREAMS} ${BLADE_AGENT_API_UPSTREAM} ${BLADE_AGENT_SOCKET_UPSTREAM} ${BLADE_AGENT_DAEMON_UPSTREAM} ${BLADE_AGENT_PYTHON_UPSTREAM}' \
    <"$nginx_template" >"$nginx_config"
nginx -t -c "$nginx_config"

uvicorn_pids=()
go_pid=""
nginx_pid=""
requested_exit=0

stop_children() {
    local pid
    for pid in "${uvicorn_pids[@]}" "$go_pid" "$nginx_pid"; do
        [[ -n "$pid" ]] || continue
        if kill -0 "$pid" 2>/dev/null; then
            kill -TERM "$pid" 2>/dev/null || true
        fi
    done
}

# Invoked indirectly by the signal traps below.
# shellcheck disable=SC2329
handle_signal() {
    requested_exit="$1"
    stop_children
}

trap 'handle_signal 143' TERM
trap 'handle_signal 130' INT
trap 'handle_signal 131' QUIT

wait_for_port() {
    local port="$1"
    local attempts="$2"
    local i
    for ((i = 0; i < attempts; i++)); do
        if (exec 3<>/dev/tcp/127.0.0.1/"$port") 2>/dev/null; then
            exec 3>&- 3<&-
            return 0
        fi
        sleep 0.5
    done
    return 1
}

echo "blade-agent entrypoint: starting Go service on 127.0.0.1:18021" >&2
runner_metrics_args=()
if [[ -n "${BLADE_RUNNER_METRICS_URLS:-}" ]]; then
    runner_metrics_args=(--runner-metrics-url "$BLADE_RUNNER_METRICS_URLS")
fi
ba serve --listen 127.0.0.1:18021 "${runner_metrics_args[@]}" &
go_pid=$!

daemon_worker_pid=""
daemon_worker_restarts=0
daemon_worker_started_at=0

if ((python_workers > 1)); then
    export BLADE_AGENT_WORKER_ID="daemon"
    export BLADE_AGENT_IS_DAEMON_WORKER="1"
    unset BLADE_AGENT_DAEMON_WORKER_URL

    echo "blade-agent entrypoint: starting daemon uvicorn on 127.0.0.1:$daemon_worker_port" >&2
    uvicorn blade_agent.server.app:create_app \
        --factory \
        --host 127.0.0.1 \
        --port "$daemon_worker_port" \
        --backlog 2048 \
        --no-access-log &
    uvicorn_pids+=($!)
    daemon_worker_pid=$!
    daemon_worker_started_at="$(date +%s)"

    export BLADE_AGENT_DAEMON_WORKER_URL="http://127.0.0.1:$daemon_worker_port"
    unset BLADE_AGENT_IS_DAEMON_WORKER
fi

http_worker_pids=()
worker_restarts=()
worker_started_at=()
worker_ports=()
now_seconds() { date +%s; }
for ((i = 0; i < python_workers; i++)); do
    worker_ports+=($((internal_port + 2 * i)))
    worker_restarts+=(0)
    worker_started_at+=("$(now_seconds)")
done

echo "blade-agent entrypoint: starting $python_workers HTTP uvicorn worker(s)" >&2
for ((i = 0; i < python_workers; i++)); do
    port="${worker_ports[i]}"
    BLADE_AGENT_WORKER_ID="$i" \
    BLADE_AGENT_SERVICE_URL="http://127.0.0.1:$port" \
    uvicorn blade_agent.server.app:create_app \
        --factory \
        --host 127.0.0.1 \
        --port "$port" \
        --backlog 2048 \
        --no-access-log &
    uvicorn_pids+=($!)
    http_worker_pids+=($!)
done


if ! wait_for_port 18021 120; then
    echo "blade-agent entrypoint: internal Go service did not become ready" >&2
    stop_children
    exit 1
fi

readiness_ports=("${worker_ports[@]}")
[[ -n "$daemon_worker_pid" ]] && readiness_ports+=("$daemon_worker_port")
for port in "${readiness_ports[@]}"; do
    if ! wait_for_port "$port" 600; then
        echo "blade-agent entrypoint: uvicorn on $port did not become reachable" >&2
        stop_children
        exit 1
    fi
done
echo "blade-agent entrypoint: all uvicorn workers are reachable" >&2

echo "blade-agent entrypoint: starting nginx on port $public_port" >&2
nginx -c "$nginx_config" -g 'daemon off;' &
nginx_pid=$!

set +e
while true; do
    if ((requested_exit != 0)); then
        break
    fi
    exited_pid=""
    exited_index=-1
    for ((i = 0; i < python_workers; i++)); do
        pid="${http_worker_pids[i]}"
        if ! kill -0 "$pid" 2>/dev/null; then
            if wait "$pid" 2>/dev/null; then :; fi
            exited_pid="$pid"
            exited_index="$i"
            break
        fi
    done

    if [[ -n "$exited_pid" ]]; then
        uptime=$(( $(now_seconds) - ${worker_started_at[exited_index]} ))
        if ((uptime >= worker_healthy_seconds)); then
            worker_restarts[exited_index]=0
        fi
        sleep_for=${worker_restarts[exited_index]}
        if ((sleep_for >= max_worker_restarts)); then
            echo "blade-agent entrypoint: worker $exited_index exited $max_worker_restarts times in a row, exiting" >&2
            requested_exit=1
            break
        fi
        delay=$((1 << sleep_for))
        ((delay > max_restart_delay)) && delay="$max_restart_delay"
        worker_restarts[exited_index]=$((sleep_for + 1))
        echo "blade-agent entrypoint: worker $exited_index exited after ${uptime}s, restarting in ${delay}s (attempt $((sleep_for + 1))/$max_worker_restarts)" >&2
        sleep "$delay"
        port="${worker_ports[exited_index]}"
        BLADE_AGENT_WORKER_ID="$exited_index" \
        BLADE_AGENT_SERVICE_URL="http://127.0.0.1:$port" \
        uvicorn blade_agent.server.app:create_app \
            --factory \
            --host 127.0.0.1 \
            --port "$port" \
            --backlog 2048 \
            --no-access-log &
        new_pid=$!
        http_worker_pids[exited_index]="$new_pid"
        worker_started_at[exited_index]="$(now_seconds)"
        for ((j = 0; j < ${#uvicorn_pids[@]}; j++)); do
            if [[ "${uvicorn_pids[j]}" == "$exited_pid" ]]; then
                uvicorn_pids[j]="$new_pid"
                break
            fi
        done
        continue
    fi

    if [[ -n "$daemon_worker_pid" ]] && ! kill -0 "$daemon_worker_pid" 2>/dev/null; then
        if wait "$daemon_worker_pid" 2>/dev/null; then :; fi
        uptime=$(( $(now_seconds) - daemon_worker_started_at ))
        if ((uptime >= worker_healthy_seconds)); then
            daemon_worker_restarts=0
        fi
        if ((daemon_worker_restarts >= max_worker_restarts)); then
            echo "blade-agent entrypoint: daemon worker exited $max_worker_restarts times in a row, exiting" >&2
            requested_exit=1
            break
        fi
        delay=$((1 << daemon_worker_restarts))
        ((delay > max_restart_delay)) && delay="$max_restart_delay"
        daemon_worker_restarts=$((daemon_worker_restarts + 1))
        echo "blade-agent entrypoint: daemon worker exited after ${uptime}s, restarting in ${delay}s (attempt $daemon_worker_restarts/$max_worker_restarts)" >&2
        sleep "$delay"
        previous_daemon_pid="$daemon_worker_pid"
        BLADE_AGENT_WORKER_ID="daemon" \
        BLADE_AGENT_IS_DAEMON_WORKER="1" \
        uvicorn blade_agent.server.app:create_app \
            --factory \
            --host 127.0.0.1 \
            --port "$daemon_worker_port" \
            --backlog 2048 \
            --no-access-log &
        daemon_worker_pid=$!
        daemon_worker_started_at="$(now_seconds)"
        for ((j = 0; j < ${#uvicorn_pids[@]}; j++)); do
            if [[ "${uvicorn_pids[j]}" == "$previous_daemon_pid" ]]; then
                uvicorn_pids[j]="$daemon_worker_pid"
                break
            fi
        done
        continue
    fi

    if ! kill -0 "$go_pid" 2>/dev/null; then
        echo "blade-agent entrypoint: Go service exited" >&2
        requested_exit=1
        break
    fi
    if ! kill -0 "$nginx_pid" 2>/dev/null; then
        echo "blade-agent entrypoint: nginx exited" >&2
        requested_exit=1
        break
    fi
    sleep 1
done

stop_children
for pid in "${uvicorn_pids[@]}" "$go_pid" "$nginx_pid"; do
    [[ -n "$pid" ]] || continue
    wait "$pid" 2>/dev/null
 done
set -e

if ((requested_exit != 0)); then
    exit "$requested_exit"
fi
exit 1
