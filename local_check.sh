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
# 两个首页 hero 标题的衬线子集只含那几句文案的字形。改了文案不重新生成的话，
# 浏览器会安静地退回无衬线——没有报错、没有日志，只是标题不再是衬线了。
uv run --with "fonttools[woff]" --with brotli \
  python scripts/build_serif_subset.py --check
# 以下用例只能在 Linux 沙箱环境运行，非 Linux（本地 macOS）必然失败，故仅在非 Linux 上跳过；
# Linux（CI）不加过滤，全部照常运行。
# - test_docker_async_exec.py 的 foreground wrapper 用例依赖 Linux 的 setsid（macOS 无此命令）
# - test_flexible_workspace.py 的 CD 复制用例依赖 GNU find 的 -printf（macOS BSD find 不支持）
# - test_windows_compat 的路径用例：macOS 上 /etc→/private/etc 软链使 resolve_path 展开路径，
#   与 Linux（/etc 为真目录）结果不同，仅 macOS 挂。
pytest_deselect=()
if [ "$(uname -s)" != "Linux" ]; then
  pytest_deselect=(
    --deselect "tests/test_docker_async_exec.py::test_foreground_wrapper_honors_cancel_before_command"
    --deselect "tests/test_docker_async_exec.py::test_foreground_wrapper_honors_cancel_after_command_starts_without_stream_reader"
    --deselect "tests/test_docker_async_exec.py::test_foreground_wrapper_does_not_expose_control_prefix_to_command"
    --deselect "tests/test_docker_async_exec.py::test_foreground_wrapper_uses_non_login_shell"
    --deselect "tests/test_flexible_workspace.py::test_cd_copies_all_files_and_persists_workspace_change"
    --deselect "tests/test_flexible_workspace.py::test_concurrent_cd_copy_serializes_shared_target"
    --deselect "tests/test_windows_compat.py::test_resolve_path_unix_absolute_outside_root_is_preserved"
  )
fi
pytest_workers="${PYTEST_WORKERS:-4}"
(cd daemonrpc && GOWORK=off go test ./...)
# Match CI: prepare the Go history fixture outside pytest's per-test timeout.
(cd ba && GOWORK=off go test ./internal/server -run '^$')
uv run --no-sync pytest -q -n "$pytest_workers" --dist loadfile --block-external-network --timeout=30 --durations=20 \
  --deselect tests/test_server_frontend.py::test_create_app_resolves_default_paths_from_repo_root \
  ${pytest_deselect[@]+"${pytest_deselect[@]}"}
uv run --no-sync pytest -q -n 0 --timeout=30 \
  tests/test_server_frontend.py::test_create_app_resolves_default_paths_from_repo_root
# 跨语言校验启动真实 Node/Go 子进程（含冷编译），标记 process 以保留快速门禁
# 的 30 秒预算；串行阶段补跑 Context、turns 定位和运行环境加密互通。
uv run --no-sync pytest -q -n 0 --timeout=120 --run-process \
  tests/test_socketio_session_route_proxy.py::test_routed_context_raw_event_matches_history_projection \
  tests/test_socketio_session_route_proxy.py::test_turns_locate_window_matches_python_handler \
  tests/test_partner_skill_install.py::test_skill_upload_delivers_public_raw_command_and_sdk_recovers_once \
  tests/test_runtime_env_crypto.py::test_runtime_env_interop
# 插件 MCP 入口脚本的 SDK 代次判定/1.x 通道注入靠真实子进程验证；该文件整体
# 标记 process，不在默认集合里执行。为保证 CI 步骤数不增长，这里只在本机校验补跑
# （手动跑：uv run pytest --run-process tests/test_plugin_mcp_command.py）。
uv run --no-sync pytest -q -n 0 --timeout=120 --run-process \
  tests/test_plugin_mcp_command.py

cd web
# 包名写错会静默跳过（pnpm 只提示 "No projects matched"），SDK 类型漂移就要等 CI 才暴露。
pnpm -F @blade-hq/agent-client gen:types
git diff --exit-code packages/agent-client/src/types/
pnpm api:check
pnpm typecheck
pnpm lint
pnpm lint:compat
pnpm sdk:pack:check

# Same explicit offline extension gate as CI; build supplies smoke-test artifacts.
pnpm --fail-if-no-match --filter @blade/browser-extension build
pnpm --fail-if-no-match --filter @blade/browser-extension test:unit
