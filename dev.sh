#!/usr/bin/env bash

set -euo pipefail
cd "$(dirname "$0")"

set -m

export NO_PROXY="${NO_PROXY:+$NO_PROXY,}localhost,127.0.0.1,::1"
export no_proxy="${no_proxy:+$no_proxy,}localhost,127.0.0.1,::1"

require_port_free() {
  if lsof -nP -tiTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1; then
    echo "ERROR: 端口 $1 已被占用（$2）。先看清占用者再自行处理："
    lsof -nP -iTCP:"$1" -sTCP:LISTEN || true
    exit 1
  fi
}
PUBLIC_PORT="${BLADE_AGENT_PORT:-8020}"
INTERNAL_PORT="${BLADE_AGENT_INTERNAL_PORT:-18020}"
require_port_free "$PUBLIC_PORT" "Go 网关"
require_port_free "$INTERNAL_PORT" "后端 uvicorn"
require_port_free 18021 "Go MCP 内部接口"
require_port_free 16379 "runner Redis"
require_port_free 18122 "runner 健康检查"
require_port_free 18123 "runner pprof"
require_port_free 5927 "前端 vite dev server"

export SANDBOX_IMAGE="${SANDBOX_IMAGE:-registry.cn-beijing.aliyuncs.com/bladeai/blade-sandbox:v0.0.19}"

if [ -z "${BLADE_DEV_LICENSE_UNLOCK:-}" ] && [ -f .env ]; then
  _bdlu_line="$(grep -E '^[[:space:]]*BLADE_DEV_LICENSE_UNLOCK=' .env | tail -1 || true)"
  if [ -n "$_bdlu_line" ]; then
    export BLADE_DEV_LICENSE_UNLOCK="${_bdlu_line#*=}"
  fi
  unset _bdlu_line
fi
if [ -n "${BLADE_DEV_LICENSE_UNLOCK:-}" ] && [ -z "${BLADE_SERVICE_OAUTH_URL:-}" ]; then
  echo "==> license 门开发旁路已启用（读自 .env 的 BLADE_DEV_LICENSE_UNLOCK，仅源码环境有效）"
fi

BACKEND_PID=""
FRONTEND_PID=""
cleanup() {
  echo ""
  echo "stopping..."
  for _pid in ${BACKEND_PID:-} ${FRONTEND_PID:-}; do
    kill -- -"$_pid" 2>/dev/null || kill "$_pid" 2>/dev/null || true
  done
  wait 2>/dev/null || true
}
trap cleanup EXIT

echo "==> uv sync"
uv sync

echo "==> pnpm install"
(cd web && pnpm install)

echo "==> build @blade-hq/agent-kit"
(cd web && pnpm --filter @blade-hq/agent-kit build)

echo "==> starting backend, Redis and runner"
./start_server.sh &
BACKEND_PID=$!

echo "==> waiting for backend to be ready..."
BACKEND_READY=0
for i in $(seq 1 600); do
  if curl --noproxy localhost -sf http://localhost:$PUBLIC_PORT/api/health > /dev/null 2>&1; then
    echo "==> backend ready"
    BACKEND_READY=1
    break
  fi
  if ! kill -0 "$BACKEND_PID" 2>/dev/null; then
    echo "ERROR: backend exited unexpectedly"
    exit 1
  fi
  sleep 1
done
if [ "$BACKEND_READY" != "1" ]; then
  echo "ERROR: backend 10 分钟内未就绪（进程活着但 /api/health 不通），不再继续起前端"
  exit 1
fi

echo "==> starting frontend on :5927"
(cd web/apps/web && VITE_BACKEND_URL="${VITE_BACKEND_URL:-http://localhost:$PUBLIC_PORT}" pnpm dev) &
FRONTEND_PID=$!

echo ""
echo "✓ backend:  http://localhost:$PUBLIC_PORT"
echo "✓ frontend: http://localhost:5927  (use this for development)"
echo "  press Ctrl-C to stop both"
echo ""

# 不用 `wait -n`：macOS 自带 bash 3.2 不支持；Ctrl-C 由 SIGINT 中断 sleep → trap 清理。
while kill -0 "$BACKEND_PID" 2>/dev/null && kill -0 "$FRONTEND_PID" 2>/dev/null; do
  sleep 2
done
if ! kill -0 "$BACKEND_PID" 2>/dev/null; then
    echo "ERROR: backend 已退出，回收前端后结束"
else
  echo "ERROR: frontend 已退出，回收后端后结束"
fi
exit 1
