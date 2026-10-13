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

# 单容器内起几个 HTTP uvicorn。默认 1：不设这个变量的部署行为与原来完全一致。
readonly python_workers_raw="${BLADE_AGENT_PYTHON_WORKERS:-1}"

# Which backend answers a client route such as /chat/{id}. The Go gateway serves
# the app shell from the same directory nginx reads, so the two always agree on
# which build is live. The index check below already refuses to start without a
# build, so this is a plain switch and not a conditional upstream.
readonly spa_upstream="http://blade_agent_go"

# 一个 worker 连续崩溃多少次后整体退出。达到上限时让容器重启策略接手：
# 反复重启同一个 worker 只会在日志里刷屏，掩盖真正的启动失败。
readonly max_worker_restarts=5
# 重启退避上限，避免启动期 crash loop 把 CPU 打满。
readonly max_restart_delay=30
# worker 活过这么久就认为它这次是被成功拉起的，重启计数归零。
# 不归零的话，一个每小时偶发退出的 worker 早晚会撞上上限，把好端端的
# 容器整个带下去——连续崩溃和长期偶发退出的处置必须不同。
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

# HTTP worker 端口从内部端口起连续分配（步长 2，给 Go 端口让位）。连续而不是
# 间隔：nginx upstream、SERVICE_URL 和这里必须一一对应，可推算的编号比手写一组
# 值更不容易错。
#
# 例：internal=18020、workers=4 → HTTP 18020/18022/18024/18026。
readonly max_http_worker_port=$((internal_port + 2 * (python_workers - 1)))
if ((max_http_worker_port > 65535)); then
    echo "blade-agent entrypoint: worker ports overflow the valid range" >&2
    exit 64
fi

# daemon worker 放在内部端口**下方**，不排在业务端口之后。业务阶梯只向上长，
# 所以基数下面那一个号对任意 worker 数都不会被占。
#
# 排在后面会被缩容咬到：8 worker 时 daemon 在 18036，缩到 4 worker 就落在
# 18028——那正是缩容前某个业务 worker 的端口。老会话的归属行还指着 18028
# （归属只在创建时写一次，没有失效路径，重启也不会重绑），请求于是被转发给
# 一个活着、但没有这个会话运行态的进程。daemon worker 不设
# BLADE_AGENT_SERVICE_URL，路由代理是关的，它会把一切当本地处理——既不再
# 转发也不报路由错误，返回 200 和一个不对的答案（#2789）。放到下方之后，孤儿
# 归属一律指向没人监听的端口，干净地 502 并留下 session route proxy failed。
#
# 顺带：daemon 端口不再随 worker 数漂移，扩缩容时 blade-cli 的重连落点稳定。
readonly daemon_worker_port=$((internal_port - 1))
# 下方那个号不在 validate_port 的保护范围里，得自己挡——配错了要在启动期响一
# 声，而不是等到 nginx 把 daemon 连接转给别人。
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

export BLADE_AGENT_PORT="$public_port"
export BLADE_AGENT_INTERNAL_PORT="$internal_port"
export FRONTEND_DIST_DIR="$frontend_dist"
export BLADE_AGENT_SPA_UPSTREAM="$spa_upstream"
export BLADE_AGENT_PYTHON_WORKERS="$python_workers"
export BLADE_AGENT_DAEMON_WORKER_PORT="$daemon_worker_port"

# nginx 的 upstream 语法无法循环，worker 列表由这里生成。
# 单 worker 时仍走原来的固定 upstream，不引入 hash：保持已部署实例行为不变。
http_worker_upstreams=""
for ((i = 0; i < python_workers; i++)); do
    http_worker_upstreams+="        server 127.0.0.1:$((internal_port + 2 * i));"$'\n'
done
export BLADE_AGENT_HTTP_WORKER_UPSTREAMS="${http_worker_upstreams%$'\n'}"

# 单 worker 时连 daemon worker 都不拆出来：/ws/daemon 回到业务进程，
# 跨进程转发整条链路不启用。这样「不设 BLADE_AGENT_PYTHON_WORKERS 的部署
# 与改动前完全一致」才是真的——只挡住 hash 分流是不够的，daemon 连接被
# 拆到另一个进程本身就会改变 DaemonRegistry 的所有进程内读取。
#
# BLADE_AGENT_PYTHON_UPSTREAM 是 Go 生成的路由 map 的兜底目标（模板里的
# $blade_agent_python_upstream）。它必须跟 API 走同一个 upstream：Go 的
# regex location 优先于 /api/ 前缀，兜底目标要是钉死在单 worker 上，创建会话
# 就恒定落主 worker，会话归属跟着恒定集中（#2756）。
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
envsubst '${BLADE_AGENT_PORT} ${BLADE_AGENT_INTERNAL_PORT} ${FRONTEND_DIST_DIR} ${BLADE_AGENT_SPA_UPSTREAM} ${BLADE_AGENT_PYTHON_WORKERS} ${BLADE_AGENT_DAEMON_WORKER_PORT} ${BLADE_AGENT_HTTP_WORKER_UPSTREAMS} ${BLADE_AGENT_API_UPSTREAM} ${BLADE_AGENT_SOCKET_UPSTREAM} ${BLADE_AGENT_DAEMON_UPSTREAM} ${BLADE_AGENT_PYTHON_UPSTREAM}' \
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

# 空表示没有独立的 daemon worker（单 worker 部署）。
daemon_worker_pid=""
daemon_worker_restarts=0
daemon_worker_started_at=0

if ((python_workers > 1)); then
    export BLADE_AGENT_WORKER_ID="daemon"
    export BLADE_AGENT_IS_DAEMON_WORKER="1"
    # daemon worker 自己持有连接，不转发给自己。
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

# 等所有 uvicorn 真的接受连接再放 nginx 进来。否则启动窗口里 nginx 会把
# 请求转给还没 bind 的 worker，用户看到一批 502。

if ! wait_for_port 18021 120; then
    echo "blade-agent entrypoint: internal Go service did not become ready" >&2
    stop_children
    exit 1
fi

readiness_ports=("${worker_ports[@]}")
[[ -n "$daemon_worker_pid" ]] && readiness_ports+=("$daemon_worker_port")
for port in "${readiness_ports[@]}"; do
    # Cold recovery includes all durable histories. Match the Python peer's
    # five-minute recovery budget, including slow PostgreSQL WAL flushes.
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

# 监督循环。只处理进程退出（按用户决策，不做僵尸探针）：谁退了就带退避
# 重启谁。nginx 或 Go 退出、或某个 worker 连续崩溃超限，整体退出让容器
# 重启策略接手。
set +e
while true; do
    # 信号处理器已经 TERM 过所有子进程，此时它们的退出是我们要求的。
    # 不先看这个标志，下面的重启分支会把刚杀掉的 worker 原地拉起来，
    # docker stop 于是拖到宽限期超时被 SIGKILL，而不是干净退出。
    if ((requested_exit != 0)); then
        break
    fi
    exited_pid=""
    exited_index=-1
    for ((i = 0; i < python_workers; i++)); do
        pid="${http_worker_pids[i]}"
        if ! kill -0 "$pid" 2>/dev/null; then
            # 已经回收过的 pid 不再处理（wait 会清掉它的槽位）。
            if wait "$pid" 2>/dev/null; then :; fi
            exited_pid="$pid"
            exited_index="$i"
            break
        fi
    done

    if [[ -n "$exited_pid" ]]; then
        # 这次跑够久就算一次成功启动，计数归零：只有连续崩溃才升级处置。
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
        # uvicorn_pids 只在 stop_children 里用，换成新 pid 才能被正确终止。
        for ((j = 0; j < ${#uvicorn_pids[@]}; j++)); do
            if [[ "${uvicorn_pids[j]}" == "$exited_pid" ]]; then
                uvicorn_pids[j]="$new_pid"
                break
            fi
        done
        continue
    fi

    # daemon worker 和 HTTP worker 一样要被拉起来：它独占 daemon 的
    # WebSocket 连接，死掉之后所有跨 worker 的 daemon RPC 都会转发到一个
    # 不存在的端口，而这条链路上没有任何一处会报错。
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
        # IS_DAEMON_WORKER=1 让它不把请求转发给自己；此时环境里已经有
        # DAEMON_WORKER_URL（给 HTTP worker 用的），这个标志会短路掉它。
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
# A supervised process exiting while the supervisor was running is a failure:
# leaving the other processes alive would produce a partially working image.
exit 1
