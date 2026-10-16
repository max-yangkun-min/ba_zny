#!/usr/bin/env bash

set -euo pipefail

RED='\033[0;31m'
NC='\033[0m'

echo "native extension check"
if ! bash scripts/check_native_extensions.sh; then
  printf "${RED}Native extension check failed. See output above.${NC}\n" >&2
  exit 1
fi

uv run ruff check conftest.py core/src/ host/src/ server/src/ tests/ \
  scripts/build_serif_subset.py \
  scripts/check_test_shards.py scripts/compact_test_durations.py
uv run pyright core/src/ server/src/
uv run python scripts/compact_test_durations.py --check
uv run --no-sync python scripts/check_test_shards.py
go build -trimpath -o /tmp/blade ./builtin/clis/blade-cli
export PATH="/tmp:${PATH}"
uv run --no-project --with "fonttools[woff]" --with brotli \
  python scripts/build_serif_subset.py --check
# 以下用例只能在 Linux 沙箱环境运行，非 Linux（本地 macOS）必然失败，故仅在非 Linux 上跳过；
# Linux（CI）不加过滤，全部照常运行。
# - test_flexible_workspace.py 的 CD 复制用例依赖 GNU find 的 -printf（macOS BSD find 不支持）
pytest_deselect=()
if [ "$(uname -s)" != "Linux" ]; then
  pytest_deselect=(
    --deselect "tests/test_flexible_workspace.py::test_cd_copies_all_files_and_persists_workspace_change"
    --deselect "tests/test_flexible_workspace.py::test_concurrent_cd_copy_serializes_shared_target"
  )
fi
pytest_workers="${PYTEST_WORKERS:-4}"
(cd daemonrpc && GOWORK=off go test ./...)
uv run --no-sync pytest -q -n "$pytest_workers" --dist loadfile --block-external-network --timeout=30 --durations=20 \
  --deselect tests/test_server_frontend.py::test_create_app_resolves_default_paths_from_repo_root \
  ${pytest_deselect[@]+"${pytest_deselect[@]}"}
uv run --no-sync pytest -q -n 0 --timeout=30 \
  tests/test_server_frontend.py::test_create_app_resolves_default_paths_from_repo_root
uv run --no-sync pytest -q -n 0 --timeout=120 --run-process \
  tests/test_runner_history_parity.py::test_routed_context_raw_event_matches_history_projection \
  tests/test_runner_history_parity.py::test_turns_locate_window_matches_python_handler \
  tests/test_partner_skill_install.py::test_skill_upload_delivers_public_raw_command_and_sdk_recovers_once \
  tests/test_runtime_env_crypto.py::test_runtime_env_interop

cd web
pnpm -F @blade-hq/agent-client gen:types
git diff --exit-code packages/agent-client/src/types/
pnpm api:check
pnpm typecheck
pnpm lint
pnpm lint:compat
pnpm sdk:pack:check

pnpm --fail-if-no-match --filter @blade/browser-extension build
pnpm --fail-if-no-match --filter @blade/browser-extension test:unit
