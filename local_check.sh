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
uv run --no-sync pytest -q -n auto --dist loadscope --timeout=30 --durations=20

cd web
pnpm -F @blade-hq/agent-kit gen:types
pnpm typecheck
pnpm lint
pnpm lint:compat
