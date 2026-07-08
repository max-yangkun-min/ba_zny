#!/usr/bin/env bash
# 一站式本地开发启动脚本：安装依赖 → 构建前端包 → 启动后端 + 前端 dev server
# 用法：./dev.sh
# 停止：Ctrl-C（会同时终止后端和前端）

set -euo pipefail
cd "$(dirname "$0")"

# ── 代理旁路（同 start_server.sh） ──
export NO_PROXY="${NO_PROXY:+$NO_PROXY,}localhost,127.0.0.1,::1"
export no_proxy="${no_proxy:+$no_proxy,}localhost,127.0.0.1,::1"

# ── 沙盒镜像 + skill 源（同 start_server.sh；否则默认 :latest 镜像不存在会启动失败） ──
export SANDBOX_IMAGE="${SANDBOX_IMAGE:-registry.cn-beijing.aliyuncs.com/bladeai/blade-sandbox:v0.0.19}"
export BLADE_SKILL_PATHS="${BLADE_SKILL_PATHS:-/Users/thoma/work_codes/selected-skills:/tmp/octagon/blade-skills}"

# ── 本地 license stub（fail-close 配套，spec 260707-license-fail-close） ──
# license 门对 unknown（bo 不可达/未配置）默认拒：单独起 ba 没有 bo 时，mock 身份
# 也会在鉴权后被 403。这里起一个只应答 validate=valid 的本地 stub，把
# BLADE_OAUTH_URL 指过去（该 env 在 ba 里只被 license client 消费）。
# 要连真 bo 调试 license 行为时，启动前 export BLADE_OAUTH_URL 即可跳过 stub。
LICENSE_STUB_PORT=19009
if [ -z "${BLADE_OAUTH_URL:-}" ]; then
  kill $(lsof -nP -tiTCP:$LICENSE_STUB_PORT -sTCP:LISTEN 2>/dev/null) 2>/dev/null || true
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
  export BLADE_OAUTH_URL="http://127.0.0.1:$LICENSE_STUB_PORT"
  echo "==> license stub on :$LICENSE_STUB_PORT (BLADE_OAUTH_URL 指向本地 stub，license 门恒 valid)"
fi

# ── 清理旧进程 ──
cleanup() {
  echo ""
  echo "stopping..."
  kill $(lsof -nP -tiTCP:8020 -sTCP:LISTEN 2>/dev/null) 2>/dev/null || true
  kill $(lsof -nP -tiTCP:5927 -sTCP:LISTEN 2>/dev/null) 2>/dev/null || true
  kill $(lsof -nP -tiTCP:19009 -sTCP:LISTEN 2>/dev/null) 2>/dev/null || true
  wait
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
kill $(lsof -nP -tiTCP:8020 -sTCP:LISTEN 2>/dev/null) 2>/dev/null || true
uv run uvicorn blade_agent.server.app:create_app --factory --port 8020 &
BACKEND_PID=$!

echo "==> waiting for backend to be ready..."
for i in $(seq 1 60); do
  if curl --noproxy localhost -sf http://localhost:8020/api/health > /dev/null 2>&1; then
    echo "==> backend ready"
    break
  fi
  if ! kill -0 "$BACKEND_PID" 2>/dev/null; then
    echo "ERROR: backend exited unexpectedly"
    exit 1
  fi
  sleep 1
done

# ── 启动前端 dev server（后台） ──
echo "==> starting frontend on :5927"
kill $(lsof -nP -tiTCP:5927 -sTCP:LISTEN 2>/dev/null) 2>/dev/null || true
(cd web/apps/web && pnpm dev) &
FRONTEND_PID=$!

echo ""
echo "✓ backend:  http://localhost:8020"
echo "✓ frontend: http://localhost:5927  (use this for development)"
echo "  press Ctrl-C to stop both"
echo ""

wait
