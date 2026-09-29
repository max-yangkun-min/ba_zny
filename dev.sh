#!/usr/bin/env bash
# 一站式本地开发启动脚本：安装依赖 → 构建前端包 → 启动后端 + 前端 dev server
# 用法：./dev.sh
# 停止：Ctrl-C（只回收本脚本启动的进程树，不按端口误杀他人进程）
# license：无 bo 时自动启用开发旁路（见下方 BLADE_DEV_LICENSE_UNLOCK 段）

set -euo pipefail
cd "$(dirname "$0")"

# 每个后台任务独立进程组：cleanup 用负 PID 一次杀干净整棵进程树
# （uvicorn reload 子进程 / pnpm dev 的 vite 子进程），不殃及无关进程。
set -m

# ── 代理旁路（同 start_server.sh） ──
export NO_PROXY="${NO_PROXY:+$NO_PROXY,}localhost,127.0.0.1,::1"
export no_proxy="${no_proxy:+$no_proxy,}localhost,127.0.0.1,::1"

# ── 端口预检：占用即报错退出，绝不按端口 kill ──
# AGENTS.md 红线：kill $(lsof -tiTCP:<port>) 会误杀 OrbStack 端口转发/别的 dev server。
require_port_free() {  # require_port_free <port> <用途>
  if lsof -nP -tiTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1; then
    echo "ERROR: 端口 $1 已被占用（$2）。先看清占用者再自行处理："
    lsof -nP -iTCP:"$1" -sTCP:LISTEN || true
    exit 1
  fi
}
require_port_free 8020 "Go 网关"
require_port_free 18020 "后端 uvicorn"
require_port_free 18021 "Go MCP 内部接口"
require_port_free 5927 "前端 vite dev server"

# ── 沙盒镜像（同 start_server.sh；否则默认 :latest 镜像不存在会启动失败） ──
export SANDBOX_IMAGE="${SANDBOX_IMAGE:-registry.cn-beijing.aliyuncs.com/bladeai/blade-sandbox:v0.0.19}"

# ── skill 源：候选默认路径按存在性过滤 ──
# BLADE_SKILL_PATHS 显式设置时 source_paths 会校验目录存在、缺失即 raise——
# 干净 checkout 上硬塞不存在的默认值会让 create_app() 起不来。都不存在则不设，
# 交给服务端内置默认。
if [ -z "${BLADE_SKILL_PATHS:-}" ]; then
  _skill_paths=""
  for _d in /Users/thoma/work_codes/selected-skills /tmp/octagon/blade-skills; do
    [ -d "$_d" ] && _skill_paths="${_skill_paths:+$_skill_paths:}$_d"
  done
  if [ -n "$_skill_paths" ]; then
    export BLADE_SKILL_PATHS="$_skill_paths"
    echo "==> BLADE_SKILL_PATHS=$_skill_paths"
  fi
fi

# ── 只把 license 旁路密串从 .env export 进环境 ──
# license 门开发旁路 BLADE_DEV_LICENSE_UNLOCK（fail-close 配套，spec
# 260707-license-fail-close §5A）：单独起 ba（无 bo）时 license 门对 unknown 默认拒，
# mock 身份也会被 403。密串不入库、不写死在脚本——开发者在自己的 .env（gitignore）
# 里填 BLADE_DEV_LICENSE_UNLOCK=<密串>，值向维护者索取；模板见 .env.example。
# 只单独取这一行 export，不全量 source .env（避免把 .env 其它变量意外注入进程环境）。
# 源码环境存在 services/dev_license_unlock.py（镜像构建时剔除并断言），密串校验通过
# 才旁路。要连真 bo 调试 license 时改配 BLADE_SERVICE_OAUTH_URL；BLADE_ENV=production 下
# 旁路恒不生效。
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

# ── 清理：只杀本脚本启动的进程树（负 PID = 整个进程组） ──
BACKEND_PID=""
GO_PID=""
FRONTEND_PID=""
cleanup() {
  echo ""
  echo "stopping..."
  for _pid in ${BACKEND_PID:-} ${GO_PID:-} ${FRONTEND_PID:-}; do
    kill -- -"$_pid" 2>/dev/null || kill "$_pid" 2>/dev/null || true
  done
  wait 2>/dev/null || true
}
trap cleanup EXIT

# ── Python 依赖 ──
echo "==> uv sync"
uv sync

# ── CLI 构建（如果存在） ──
if [ -d builtin/clis/blade-cli ]; then
  echo "==> build CLI"
  make -C builtin/clis/blade-cli build-all
fi

# ── 前端依赖 + 构建 workspace 包 ──
echo "==> pnpm install"
(cd web && pnpm install)

echo "==> build @blade-hq/agent-kit"
(cd web && pnpm --filter @blade-hq/agent-kit build)

# ── 启动后端（后台） ──
echo "==> starting backend on :18020"
uv run uvicorn blade_agent.server.app:create_app --factory --host 127.0.0.1 --port 18020 &
BACKEND_PID=$!

echo "==> starting Go gateway on :8020"
go run ./ba/cmd/ba serve --listen 0.0.0.0:8020 --internal-listen 127.0.0.1:18021 --dev-fallback http://127.0.0.1:18020 &
GO_PID=$!

echo "==> waiting for backend to be ready..."
BACKEND_READY=0
for i in $(seq 1 60); do
  if curl --noproxy localhost -sf http://localhost:8020/api/health > /dev/null 2>&1; then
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
  echo "ERROR: backend 60s 内未就绪（进程活着但 /api/health 不通），不再继续起前端"
  exit 1
fi

# ── 启动前端 dev server（后台） ──
echo "==> starting frontend on :5927"
(cd web/apps/web && pnpm dev) &
FRONTEND_PID=$!

echo ""
echo "✓ backend:  http://localhost:8020"
echo "✓ frontend: http://localhost:5927  (use this for development)"
echo "  press Ctrl-C to stop both"
echo ""

# 任一进程先退出即结束整个脚本（EXIT trap 回收幸存者），不留半残的栈。
# 不用 `wait -n`：macOS 自带 bash 3.2 不支持；Ctrl-C 由 SIGINT 中断 sleep → trap 清理。
while kill -0 "$BACKEND_PID" 2>/dev/null && kill -0 "$GO_PID" 2>/dev/null && kill -0 "$FRONTEND_PID" 2>/dev/null; do
  sleep 2
done
if ! kill -0 "$BACKEND_PID" 2>/dev/null; then
    echo "ERROR: backend 已退出，回收前端后结束"
elif ! kill -0 "$GO_PID" 2>/dev/null; then
    echo "ERROR: Go 网关已退出，回收其余进程后结束"
else
  echo "ERROR: frontend 已退出，回收后端后结束"
fi
exit 1
