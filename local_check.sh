#!/usr/bin/env bash

set -euo pipefail

RED='\033[0;31m'
YELLOW='\033[1;33m'
NC='\033[0m'

tmp_dir="$(mktemp -d)"
trap 'rm -rf "$tmp_dir"' EXIT

echo "pyarmor check"
if ! uvx --python 3.12 --from pyarmor-cli pyarmor gen -r \
  --exclude '**/langchain_runner.py' \
  --exclude '**/legacy_mcp_adapter.py' \
  --exclude '**/tests/**' \
  --exclude '**/test_*.py' \
  --exclude '**/solutions/builtin/*/skills/**' \
  --exclude '**/tokenize/data/**' \
  -O "$tmp_dir/dist" \
  core/src/blade_agent/core \
  host/src/blade_agent/host; then
  printf "${RED}PyArmor check failed. See output above.${NC}\n" >&2
  exit 1
fi

MAX_LINES=1500
FAILED=0
while IFS= read -r -d '' f; do
  LINES=$(wc -l < "$f")
  if [ "$LINES" -gt "$MAX_LINES" ]; then
    printf "${YELLOW}%s has %s lines (max %s)${NC}\n" "$f" "$LINES" "$MAX_LINES"
    FAILED=1
  fi
done < <(
  find core/src/ host/src/ -name "*.py" \
    ! -path "*/tests/*" \
    ! -path "*/solutions/builtin/*/skills/*" \
    ! -path "*/tokenize/data/*" \
    ! -name "test_*.py" \
    ! -name "legacy_mcp_adapter.py" \
    -print0
)

if [ "$FAILED" -eq 1 ]; then
  printf "${RED}Some PyArmor source files exceed the %s line limit.${NC}\n" "$MAX_LINES" >&2
  exit 1
fi

uv run ruff check core/src/ tui/src/ server/src/ tests/
uv run pyright core/src/ server/src/ tui/src/
# 以下用例只能在 Linux 沙箱环境运行，非 Linux（本地 macOS）缺少对应命令时必然失败，故仅在非 Linux 上跳过：
# - test_docker_async_exec.py 的 foreground wrapper 用例依赖 Linux 的 setsid（macOS 无此命令）
# - test_flexible_workspace.py 的 CD 复制用例依赖 GNU find 的 -printf（macOS BSD find 不支持）
# Linux（CI）不加过滤，全部照常运行。
pytest_deselect=()
if [ "$(uname -s)" != "Linux" ]; then
  pytest_deselect=(
    --deselect "tests/test_docker_async_exec.py::test_foreground_wrapper_honors_cancel_before_command"
    --deselect "tests/test_docker_async_exec.py::test_foreground_wrapper_honors_cancel_after_command_starts_without_stream_reader"
    --deselect "tests/test_docker_async_exec.py::test_foreground_wrapper_does_not_expose_control_prefix_to_command"
    --deselect "tests/test_docker_async_exec.py::test_foreground_wrapper_uses_non_login_shell"
    --deselect "tests/test_flexible_workspace.py::test_cd_copies_all_files_and_persists_workspace_change"
    --deselect "tests/test_flexible_workspace.py::test_concurrent_cd_copy_serializes_shared_target"
  )
fi
uv run --no-sync pytest -q -n auto --dist loadscope --timeout=30 --durations=20 \
  ${pytest_deselect[@]+"${pytest_deselect[@]}"}

cd web
pnpm -F @blade-hq/agent-kit gen:types
pnpm typecheck
pnpm lint
pnpm lint:compat
