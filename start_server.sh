#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")"

# shell 全局代理会让 httpx 把 localhost 请求也转发给代理，导致
# 访问本地 skill registry / langfuse 等内网服务返回 502。
# 通过 NO_PROXY 把本地地址列入旁路清单。
export NO_PROXY="${NO_PROXY:+$NO_PROXY,}localhost,127.0.0.1,::1"
export no_proxy="${no_proxy:+$no_proxy,}localhost,127.0.0.1,::1"

if [ -d cli ]; then
  make -C cli build-all
fi

# 禁止启用自动重载：后端运行时会写入 workspace/ 会话文件，
# 自动重载监听到这些写入会重启进程并断开 WebSocket。
exec uv run uvicorn blade_agent.server.app:create_app \
  --factory \
  --port 8020 \
  --backlog 2048
