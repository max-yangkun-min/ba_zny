#!/usr/bin/env bash
# 在 Linux 容器里跑 blade-agent 的 Python 测试，规避本机 macOS 的平台差异
# （/etc→/private/etc、/var/folders→/private/var/folders 等符号链接，以及缺 setsid /
#  GNU find 的用例——这些在本机 macOS 上会挂，但在 Linux / CI 上是绿的）。
#
# 测的是**当前工作树**（含未提交改动）：仓库以只读挂载再拷进容器，绝不写回本机
# （避免 Linux 编出来的原生扩展 .so 覆盖本机 macOS 的产物）。
#
# 用法：
#   scripts/test-linux.sh                                   # 默认跑本机 macOS 会挂、Linux 应绿的那几个用例
#   scripts/test-linux.sh tests/test_org_directory.py -q    # 跑指定测试
#   scripts/test-linux.sh -k assignable -q
#   scripts/test-linux.sh tests/ -n 4 -q                    # 跑全量（较慢）
#
# 首次装依赖（build-essential + uv sync）稍慢；之后 venv 与 uv 下载缓存用命名卷保留，
# 重复运行很快。BLADE_TEST_IMAGE 可换基础镜像。
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
IMAGE="${BLADE_TEST_IMAGE:-python:3.12-bookworm}"

# 默认目标：与 local_check.sh 的非 Linux 排除项保持一致（依赖 GNU find）。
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
