# 实施计划

- [x] 1. 固定 pytest 收集范围
  - **文件**: `pyproject.toml`
  - **做什么**: 增加 `testpaths`，扩展 `norecursedirs`
  - **完成标准**: `uv run pytest --collect-only -q` 不扫描非测试目录
  - **关联决策**: D-01

- [x] 2. 增加默认重型测试跳过策略
  - **文件**: `conftest.py`, `tests/test_server_e2e.py`
  - **做什么**: 新增 `--run-docker` / `--run-e2e`；默认跳过重型 marker；给真实 server e2e 补模块标记
  - **完成标准**: 单个 Docker/e2e 用例默认 skipped，带显式参数才运行
  - **关联决策**: D-02, D-03

- [x] 3. CI 增加 pytest 快速层
  - **文件**: `.github/workflows/ci.yml`
  - **做什么**: 增加 `agent-kit-python/**` path filter；新增 `test-python` job；最终 gate 检查该 job
  - **完成标准**: Python 相关 PR 会运行 pytest 快速层，失败时 CI gate 失败
  - **关联决策**: D-04

- [x] 4. 本地验证并记录结果
  - **文件**: `docs/specs/260610-test-suite-fast-gate/tasks.md`
  - **做什么**: 运行 collect、skip 行为、代表性快速测试、lint
  - **完成标准**: 验证命令通过或明确记录剩余失败原因
  - **关联决策**: D-01, D-02, D-04

## 验证结果

- `uv run pytest --collect-only -q`: 1765 tests collected in 1.31s
- `uv run pytest -q tests/test_server_e2e.py::test_server_rest_socket_projection_e2e`: 1 skipped，原因显示 `需要 --run-e2e`
- `uv run pytest --collect-only -q --run-e2e tests/test_server_e2e.py::test_server_rest_socket_projection_e2e`: 1 test collected
- `uv run pytest --collect-only -q -m e2e tests/test_server_e2e.py::test_server_rest_socket_projection_e2e`: 1 test collected
- `uv run pytest -q tests/test_sandbox_docker_integration.py::test_real_runtime_file_tools_share_container_filesystem_and_root_home`: 1 skipped，默认不触碰 Docker
- `uv run pytest --collect-only -q -m "docker or requires_docker" tests/test_sandbox_docker_integration.py::test_real_runtime_file_tools_share_container_filesystem_and_root_home`: 1 test collected
- `uv run pytest -q tests/test_casdoor_e2e.py`: 1 passed
- `uv run pytest --collect-only -q --run-e2e tests/compaction/test_compactor_roundtrip.py::test_llm_can_answer_after_compaction`: 3 tests collected
- `uv run pytest --collect-only -q -m compaction_online tests/compaction/test_compactor_roundtrip.py::test_llm_can_answer_after_compaction`: 3 tests collected
- `cd agent-kit-python && uv run pytest --collect-only -q`: 29 tests collected in 0.10s
- `uv run ruff check conftest.py core/src/ host/src/ server/src/ tests/`: passed
- `uv run pytest -q --timeout=30 --durations=20`: 1721 passed, 44 skipped, 6 warnings in 117.38s

## CI 失败后追加验证

- `uv run pytest -q -rs tests/test_artifact_helpers.py::test_infer_content_type_falls_back_for_presentation_extensions tests/test_container_skill_source.py::test_get_skill_content_resolves_container_skill`: 2 passed
- `uv run pytest -q -rs tests/test_background.py::test_engine_background_tasks_use_task_ids tests/test_host_sessions.py::test_engine_create_session_initializes_skill_data_for_skill_editor_solution tests/test_session_layout.py::test_engine_create_session_initializes_template_files_inside_user_workspace tests/test_sandbox_local.py::test_execute_custom_cwd tests/test_sandbox_local_background.py::test_local_background_stop_terminates_process tests/test_host_execution.py::test_session_execution_runtime_drop_session_stops_background_tasks`: 6 skipped，分别归入 Docker/process 显式层
- `uv run pytest --collect-only -q -m process tests/test_sandbox_local.py::test_execute_custom_cwd tests/test_host_execution.py::test_session_execution_runtime_drop_session_stops_background_tasks`: 2 tests collected
- `uv run pytest --collect-only -q -m docker tests/test_background.py::test_engine_background_tasks_use_task_ids tests/test_host_sessions.py::test_engine_create_session_initializes_skill_data_for_skill_editor_solution`: 2 tests collected
- `uv run ruff check conftest.py host/src/blade_agent/host/tool_host/_artifact_helpers.py host/src/blade_agent/host/tool_host/skill.py tests/test_artifact_helpers.py tests/test_container_skill_source.py tests/test_background.py tests/test_host_execution.py tests/test_host_sessions.py tests/test_sandbox_local.py tests/test_sandbox_local_background.py tests/test_session_layout.py`: passed
- `uv run pyright host/src/blade_agent/host/tool_host/skill.py host/src/blade_agent/host/tool_host/_artifact_helpers.py`: 0 errors
- `uv run pytest --collect-only -q`: 1765 tests collected in 1.06s
- `uv run pytest -q --timeout=30 --durations=20`: 1654 passed, 111 skipped, 6 warnings in 99.79s
- `uv run pytest -q tests/test_pytest_gate.py`: 2 passed
- `uv run pytest --collect-only -q -m "docker and not e2e" tests/test_background.py::test_engine_background_tasks_use_task_ids`: 1 test collected
- `uv run pytest -q -rs -m "docker and not e2e" tests/test_background.py::test_engine_background_tasks_use_task_ids`: 1 passed
- `cd agent-kit-python && uv run pytest --help | rg -- '--run-e2e'`: option registered
- `cd agent-kit-python && uv run pytest --collect-only -q --run-e2e tests/e2e/test_chat_flow.py::test_chat_flow_with_real_server`: 1 test collected
- `uv run ruff check conftest.py tests/test_pytest_gate.py`: passed
- `uv run ruff check agent-kit-python/tests/conftest.py`: passed
- `uv run pytest -q --timeout=30 --durations=20`: 1656 passed, 111 skipped, 6 warnings in 96.58s
