#!/usr/bin/env bash
# 一站式本地开发启动脚本：安装依赖 → 构建前端包 → 启动后端 + 前端 dev server
# 用法：./dev.sh
# 停止：Ctrl-C（只回收本脚本启动的进程树，不按端口误杀他人进程）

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
require_port_free 8020 "后端 uvicorn"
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

# ── 本地 license stub（fail-close 配套，spec 260707-license-fail-close） ──
# license 门对 unknown（bo 不可达/未配置）默认拒：单独起 ba 没有 bo 时，mock 身份
# 也会在鉴权后被 403。这里起一个只应答 validate=valid 的本地 stub，把
# BLADE_OAUTH_URL 指过去（该 env 在 ba 里只被 license client 消费）。
# 要连真 bo 调试 license 行为时，启动前 export BLADE_OAUTH_URL 即可跳过 stub。
STUB_PID=""
LICENSE_STUB_PORT=19009
if [ -z "${BLADE_OAUTH_URL:-}" ]; then
  require_port_free "$LICENSE_STUB_PORT" "license stub"
  python3 - "$LICENSE_STUB_PORT" <<'PYSTUB' &
import json, sys
from http.server import BaseHTTPRequestHandler, HTTPServer

class H(BaseHTTPRequestHandler):
    def do_GET(self):
        ok = self.path.startswith("/api/v1/license/validate")
        body = json.dumps(
            {"state": "valid", "validate": True, "message": "dev license stub"}
            if ok else {"error": "not found"}
        ).encode()
        self.send_response(200 if ok else 404)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass

HTTPServer(("127.0.0.1", int(sys.argv[1])), H).serve_forever()
PYSTUB
  STUB_PID=$!
  export BLADE_OAUTH_URL="http://127.0.0.1:$LICENSE_STUB_PORT"
  echo "==> license stub on :$LICENSE_STUB_PORT (BLADE_OAUTH_URL 指向本地 stub，license 门恒 valid)"
fi

# ── 清理：只杀本脚本启动的进程树（负 PID = 整个进程组） ──
BACKEND_PID=""
FRONTEND_PID=""
cleanup() {
  echo ""
  echo "stopping..."
  for _pid in ${BACKEND_PID:-} ${FRONTEND_PID:-} ${STUB_PID:-}; do
    kill -- -"$_pid" 2>/dev/null || kill "$_pid" 2>/dev/null || true
  done
  wait 2>/dev/null || true
}
trap cleanup EXIT

# ── Python 依赖 ──
echo "==> uv sync"
uv sync

# ── CLI 构建（如果存在） ──
if [ -d cli ]; then
  echo "==> build CLI"
  make -C cli build-all
fi

# ── 前端依赖 + 构建 workspace 包 ──
echo "==> pnpm install"
(cd web && pnpm install)

echo "==> build @blade-hq/agent-kit"
(cd web && pnpm --filter @blade-hq/agent-kit build)

# ── 启动后端（后台） ──
echo "==> starting backend on :8020"
uv run uvicorn blade_agent.server.app:create_app --factory --port 8020 &
BACKEND_PID=$!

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
while kill -0 "$BACKEND_PID" 2>/dev/null && kill -0 "$FRONTEND_PID" 2>/dev/null; do
  sleep 2
done
if ! kill -0 "$BACKEND_PID" 2>/dev/null; then
  echo "ERROR: backend 已退出，回收前端后结束"
else
  echo "ERROR: frontend 已退出，回收后端后结束"
fi
exit 1
