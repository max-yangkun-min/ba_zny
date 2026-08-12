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

# 禁止启用自动重载：后端运行时会写入 workspace/ 会话文件，
# 自动重载监听到这些写入会重启进程并断开 WebSocket。
exec uv run "${ENV_FILE_ARGS[@]}" uvicorn blade_agent.server.app:create_app \
  --factory \
  --port 8020 \
  --backlog 2048
