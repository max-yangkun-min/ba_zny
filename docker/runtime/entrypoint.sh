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

# Which backend answers a client route such as /chat/{id}. The Go gateway serves
# the app shell from the same directory nginx reads, so the two always agree on
# which build is live. The index check below already refuses to start without a
# build, so this is a plain switch and not a conditional upstream.
readonly spa_upstream="http://blade_agent_go"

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

export BLADE_AGENT_PORT="$public_port"
export BLADE_AGENT_INTERNAL_PORT="$internal_port"
export FRONTEND_DIST_DIR="$frontend_dist"
export BLADE_AGENT_SPA_UPSTREAM="$spa_upstream"
# The single quotes intentionally pass the variable names to envsubst.
# shellcheck disable=SC2016
envsubst '${BLADE_AGENT_PORT} ${BLADE_AGENT_INTERNAL_PORT} ${FRONTEND_DIST_DIR} ${BLADE_AGENT_SPA_UPSTREAM}' \
    <"$nginx_template" >"$nginx_config"
nginx -t -c "$nginx_config"

uvicorn_pid=""
go_pid=""
nginx_pid=""
requested_exit=0

stop_children() {
    local pid
    for pid in "$uvicorn_pid" "$go_pid" "$nginx_pid"; do
        if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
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

echo "blade-agent entrypoint: starting uvicorn on 127.0.0.1:$internal_port" >&2
uvicorn blade_agent.server.app:create_app \
    --factory \
    --host 127.0.0.1 \
    --port "$internal_port" \
    --backlog 2048 \
    --no-access-log &
uvicorn_pid=$!

echo "blade-agent entrypoint: starting Go service on 127.0.0.1:18021" >&2
ba serve --listen 127.0.0.1:18021 &
go_pid=$!

echo "blade-agent entrypoint: starting nginx on port $public_port" >&2
nginx -c "$nginx_config" -g 'daemon off;' &
nginx_pid=$!

set +e
wait -n "$uvicorn_pid" "$go_pid" "$nginx_pid"
child_status=$?
set -e

stop_children
set +e
wait "$uvicorn_pid"
wait "$go_pid"
wait "$nginx_pid"
set -e

if ((requested_exit != 0)); then
    exit "$requested_exit"
fi
if ((child_status == 0)); then
    # A server exiting cleanly without a container stop is still a failure:
    # leaving the other process alive would produce a partially working image.
    exit 1
fi
exit "$child_status"
