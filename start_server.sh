#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")"

# shell 全局代理会让 httpx 把 localhost 请求也转发给代理，导致
# 访问本地 skill registry / langfuse 等内网服务返回 502。
# 通过 NO_PROXY 把本地地址列入旁路清单。
export NO_PROXY="${NO_PROXY:+$NO_PROXY,}localhost,127.0.0.1,::1"
export no_proxy="${no_proxy:+$no_proxy,}localhost,127.0.0.1,::1"

if [ -d builtin/clis/blade-cli ]; then
  make -C builtin/clis/blade-cli build-all
fi

# .env 可选：新检出的仓库只带 .env.example，没有 .env 时 uv --env-file
# 会直接报错退出（config.py 自己也会向上找 .env，这里传只是提前给 uv 用）。
ENV_FILE_ARGS=()
if [ -f .env ]; then
  ENV_FILE_ARGS=(--env-file .env)
fi

public_port="${BLADE_AGENT_PORT:-8020}"
internal_port="${BLADE_AGENT_INTERNAL_PORT:-18020}"
if [ "$public_port" = "$internal_port" ] || [ "$public_port" = "18021" ] || [ "$internal_port" = "18021" ]; then
  echo "blade-agent: public/internal ports must be distinct and cannot use Go port 18021" >&2
  exit 64
fi

# 禁止启用自动重载：后端运行时会写入 workspace/ 会话文件，
# 自动重载监听到这些写入会重启进程并断开 WebSocket。
python_pid=""
go_pid=""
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
echo "blade-agent: starting uvicorn on 127.0.0.1:$internal_port" >&2
uv run "${ENV_FILE_ARGS[@]}" uvicorn blade_agent.server.app:create_app \
  --factory \
  --host 127.0.0.1 \
  --port "$internal_port" \
  --backlog 2048 &
python_pid=$!

echo "blade-agent: starting Go gateway on 0.0.0.0:$public_port" >&2
go run -tags blade_dev ./ba/cmd/ba serve \
  --listen "0.0.0.0:$public_port" \
  --internal-listen "127.0.0.1:18021" \
  --dev-fallback "http://127.0.0.1:$internal_port" &
go_pid=$!
set +m

while kill -0 "$python_pid" 2>/dev/null && kill -0 "$go_pid" 2>/dev/null; do
  # A terminal Ctrl-C interrupts sleep; keep the trap in charge under set -e.
  sleep 1 || true
done

if [ "$requested_exit" -ne 0 ]; then
  exit "$requested_exit"
fi
if ! kill -0 "$python_pid" 2>/dev/null; then
  echo "blade-agent: uvicorn exited unexpectedly" >&2
else
  echo "blade-agent: Go gateway exited unexpectedly" >&2
fi
stop_children
wait "$python_pid" 2>/dev/null || true
wait "$go_pid" 2>/dev/null || true
exit 1
