#!/usr/bin/env bash
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
IMAGE="${BLADE_TEST_IMAGE:-python:3.12-bookworm}"

if [ "$#" -eq 0 ]; then
  set -- -q \
    "tests/test_flexible_workspace.py::test_cd_copies_all_files_and_persists_workspace_change" \
    "tests/test_flexible_workspace.py::test_concurrent_cd_copy_serializes_shared_target"
fi

exec docker run --rm -i \
  -v "$REPO":/src:ro \
  -v blade-linux-test-venv:/venv \
  -v blade-linux-test-uvcache:/root/.cache/uv \
  -e UV_PROJECT_ENVIRONMENT=/venv \
  "$IMAGE" bash -s -- "$@" <<'INNER'
set -e
command -v gcc >/dev/null 2>&1 || { echo "[setup] apt build tools…"; apt-get update -qq >/dev/null && apt-get install -y -qq build-essential >/dev/null; }
command -v uv  >/dev/null 2>&1 || { echo "[setup] install uv…"; pip install -q uv; }

echo "[copy] 工作树 → /work（排除 workspace/.git/.venv/node_modules 等大目录，避免撑爆容器盘）…"
mkdir -p /work
tar -C /src \
  --exclude=./.git --exclude=./.venv --exclude=./.venv-linux \
  --exclude='*/node_modules' --exclude=./node_modules \
  --exclude=./workspace --exclude=./.buildx-cache --exclude=./.reload \
  --exclude=./.tmp --exclude=./tmp --exclude=./data --exclude=./test1 \
  --exclude=./cli_mobile --exclude=./docs/benchmarks \
  -cf - . | tar -C /work -xf -

cd /work
echo "[sync] uv sync（Linux venv，命名卷缓存）…"
uv sync -q
echo "[test] pytest $*"
exec uv run --no-sync pytest "$@"
INNER
