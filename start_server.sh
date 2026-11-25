#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")"

redis_password="$(python3 -c 'import secrets; print(secrets.token_hex(32))')"
redis_name="blade-agent-redis-$$"
# 同一个 EXIT 里累积清理。后面 BLADE_LOCAL_NGINX 还要再加一件：再写一次
# trap ... EXIT 会把这里覆盖掉，redis 或 nginx 就留在那里了。
cleanup_local_nginx=false
on_exit() {
  docker rm -f "$redis_name" >/dev/null 2>&1 || true
  if [[ "$cleanup_local_nginx" == "true" ]]; then
    docker compose -f docker/nginx/docker-compose.local.yaml down >/dev/null 2>&1 || true
  fi
}
trap on_exit EXIT
docker run -d --rm --name "$redis_name" \
  -p 127.0.0.1:16379:6379 \
  redis:7.4-alpine redis-server --save "" --appendonly no \
  --requirepass "$redis_password" >/dev/null
redis_ready=0
for _ in {1..30}; do
  if [[ "$(docker exec -e REDISCLI_AUTH="$redis_password" "$redis_name" redis-cli ping 2>/dev/null || true)" == PONG ]]; then
    redis_ready=1
    break
  fi
  sleep 1
done
if [[ "$redis_ready" != 1 ]]; then
  echo "blade-agent: local Redis did not become ready" >&2
  exit 1
fi
export BLADE_RUNNER_REDIS_URL="redis://:${redis_password}@127.0.0.1:16379/0"
export BLADE_RUNNER_METRICS_URLS="http://127.0.0.1:18122/metrics"

# shell 全局代理会让 httpx 把 localhost 请求也转发给代理，导致
# 访问本地 skill registry / langfuse 等内网服务返回 502。
# 通过 NO_PROXY 把本地地址列入旁路清单。
export NO_PROXY="${NO_PROXY:+$NO_PROXY,}localhost,127.0.0.1,::1"
export no_proxy="${no_proxy:+$no_proxy,}localhost,127.0.0.1,::1"

if [ -d builtin/clis/blade-cli ]; then
  make -C builtin/clis/blade-cli build-all
fi

# 连接程序下载由 nginx 直接发盘（本地也是，见 docker/nginx/app-localhost.conf.example），
# 而 start_server.sh 自己只起 Go 网关 + uvicorn，没有 nginx。默认仍然只跑直连，
# 想验下载/安装这条链时用 BLADE_LOCAL_NGINX=1 把前面那层拉起来。
#
# dist 里需要 build-daemon 产出的六个平台目录，那个要交叉编译，比 build-all 慢很多，
# 所以不默认跑；没有就只是这条下载 404，不影响其他接口。
if [[ "${BLADE_LOCAL_NGINX:-0}" == "1" ]]; then
  local_nginx_conf="docker/nginx/app-localhost.conf"
  if [[ ! -f "$local_nginx_conf" ]]; then
    echo "blade-agent: 缺少 $local_nginx_conf，先 cp docker/nginx/app-localhost.conf.example $local_nginx_conf" >&2
    exit 66
  fi
  # 这份 conf 是 gitignore 的本地副本，不会跟着 example 更新。旧副本没有
  # /api/daemon/download/ 那一段，nginx 起来后下载依然 404，而日志里只有一条
  # 代理错误，不看 conf 很难想到。
  if ! grep -q "api/daemon/download" "$local_nginx_conf"; then
    echo "blade-agent: $local_nginx_conf 里没有 /api/daemon/download/ 配置，下载会 404；请对照 app-localhost.conf.example 补上" >&2
  fi
  if [[ ! -d builtin/clis/blade-cli/dist/windows-arm64 ]]; then
    echo "blade-agent: dist 里没有分平台二进制，下载会 404；需要时跑 make -C builtin/clis/blade-cli build-daemon" >&2
  fi
  # 先置位再起容器：这一步之后还有 .env 读取和端口校验会 exit，而 compose 服务带
  # restart: unless-stopped，漏了会留下一个占着 80 端口、上游全是死的 nginx。
  # 不叫 stop_children——它引用的进程 pid 这时还没赋值，set -u 会直接报错。
  cleanup_local_nginx=true
  docker compose -f docker/nginx/docker-compose.local.yaml up -d >/dev/null
  echo "blade-agent: local nginx on http://agent.ba.test (dist 挂载见 docker-compose.local.yaml)" >&2
fi

# .env 可选：新检出的仓库只带 .env.example，没有 .env 时 uv --env-file
# 会直接报错退出（config.py 自己也会向上找 .env，这里传只是提前给 uv 用）。
ENV_FILE_ARGS=()
if [ -f .env ]; then
  set -a
  # shellcheck disable=SC1091
  . ./.env
  set +a
  ENV_FILE_ARGS=(--env-file .env)
fi
if [ -z "${OAUTH_CONFIG_YAML_PATH:-}" ] && [ ! -f configs/oauth_config.yaml ] && \
   { [ ! -f .env ] || ! grep -q '^OAUTH_CONFIG_YAML_PATH=' .env; }; then
  export OAUTH_CONFIG_YAML_PATH="$PWD/configs/oauth_config.mock.yaml"
fi

public_port="${BLADE_AGENT_PORT:-8020}"
internal_port="${BLADE_AGENT_INTERNAL_PORT:-18020}"
for reserved in 16379 18021 18122 18123; do
  if [ "$public_port" = "$reserved" ] || [ "$internal_port" = "$reserved" ]; then
    echo "blade-agent: ports 16379 (Redis), 18021 (Go gateway) and 18122/18123 (runner) are reserved" >&2
    exit 64
  fi
done
if [ "$public_port" = "$internal_port" ]; then
  echo "blade-agent: public/internal ports must be distinct" >&2
  exit 64
fi

python_pid=""
go_pid=""
runner_pid=""
requested_exit=0

stop_process_group() {
  local pid="$1"
  [ -n "$pid" ] || return 0
  if kill -0 "$pid" 2>/dev/null; then
    kill -TERM -- "-$pid" 2>/dev/null || true
  fi
}

stop_children() {
  stop_process_group "$python_pid"
  stop_process_group "$go_pid"
  stop_process_group "$runner_pid"
  # redis 与本地 nginx 的清理统一在 on_exit，这里不重复做。
}

handle_signal() {
  requested_exit="$1"
  stop_children
}

trap 'handle_signal 143' TERM
trap 'handle_signal 130' INT
trap 'handle_signal 131' QUIT
trap 'handle_signal 129' HUP

# Enable job control only while launching the two services. Bash puts each
# asynchronous pipeline in its own process group; disabling it before the
# supervisor loop keeps Ctrl-C directed to this script's foreground sleep.
set -m
echo "blade-agent: starting Go gateway on 0.0.0.0:$public_port" >&2
go run -tags blade_dev ./ba/cmd/ba serve \
  --listen "0.0.0.0:$public_port" \
  --internal-listen "127.0.0.1:18021" \
  --dev-fallback "http://127.0.0.1:$internal_port" \
  --runner-metrics-url "$BLADE_RUNNER_METRICS_URLS" &
go_pid=$!

echo "blade-agent: starting uvicorn on 127.0.0.1:$internal_port" >&2
uv run "${ENV_FILE_ARGS[@]}" uvicorn blade_agent.server.app:create_app \
  --factory \
  --host 127.0.0.1 \
  --port "$internal_port" \
  --backlog 2048 &
python_pid=$!

for attempt in {1..120}; do
  if (exec 3<>/dev/tcp/127.0.0.1/18021) 2>/dev/null; then
    exec 3>&- 3<&-
    break
  fi
  if ! kill -0 "$go_pid" 2>/dev/null || [[ "$attempt" == 120 ]]; then
    echo "blade-agent: internal Go service did not become ready" >&2
    stop_children
    exit 1
  fi
  sleep 0.5
done

echo "blade-agent: starting runner on 127.0.0.1:18122" >&2
go run ./ba/cmd/runner &
runner_pid=$!
set +m

while kill -0 "$python_pid" 2>/dev/null && kill -0 "$go_pid" 2>/dev/null && kill -0 "$runner_pid" 2>/dev/null; do
  # A terminal Ctrl-C interrupts sleep; keep the trap in charge under set -e.
  sleep 1 || true
done

if [ "$requested_exit" -ne 0 ]; then
  exit "$requested_exit"
fi
if ! kill -0 "$python_pid" 2>/dev/null; then
  echo "blade-agent: uvicorn exited unexpectedly" >&2
else
  echo "blade-agent: Go gateway or runner exited unexpectedly" >&2
fi
stop_children
wait "$python_pid" 2>/dev/null || true
wait "$go_pid" 2>/dev/null || true
wait "$runner_pid" 2>/dev/null || true
exit 1
