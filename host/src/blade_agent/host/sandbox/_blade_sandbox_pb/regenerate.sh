#!/usr/bin/env bash
set -euo pipefail

BLADE_SANDBOX_REPO="${BLADE_SANDBOX_REPO:-$HOME/workspace/blade-sandbox-service}"
OUT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HOST_DIR="$(cd "$OUT_DIR/../../../../.." && pwd)"

cd "$BLADE_SANDBOX_REPO"
uv run --project "$HOST_DIR" python -m grpc_tools.protoc \
  -I . \
  --python_out="$OUT_DIR" \
  --grpc_python_out="$OUT_DIR" \
  api/types/v1/sandbox.proto \
  api/services/lifecycle/v1/lifecycle.proto \
  api/services/exec/v1/exec.proto \
  api/services/file/v1/file.proto \
  api/services/skill/v1/skill.proto

echo "生成完成: $OUT_DIR"
