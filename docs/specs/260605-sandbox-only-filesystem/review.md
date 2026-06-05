# 实现审查记录

## 结论

本次实现已覆盖核心决策：只支持沙盒模式、启动 preflight、容器 `/root` HOME、文件工具与 Bash 共用容器文件系统、文档/图片读取通过容器 bytes 导出适配现有 reader。

## 已检查风险

- Bash 和文件工具路径已经统一使用 runtime path。fake runner 和真实 Docker runner 都收到 `/root/智能助手工作空间/{session_id}` 或 `/root` 路径。
- Docker provider 的普通 read/write/list 会触发 `_ensure_container("default")`，因此文件命令集可以触发沙盒创建。
- Web search/Jina provider 不经过 `SessionExecutionRuntime`，不会因为本次改动触发 sandbox 创建。
- `read_baked_agents_md()` 保持特殊读取路径，继续用轻量 `cat` 语义，避免 archive 读取改变缓存和重试行为。
- 文档和图片 reader 未重写 parser，统一从 runtime 导出 bytes 到临时文件，降低改动面。
- 已删除 `sandbox_enabled` / `SANDBOX_ENABLED` 产品开关、旧 host path resolution helper、Read 相似文件 fallback 兼容逻辑。

## 验证

- `uv run ruff check host/src/ server/src/ tests/test_sandbox_preflight.py tests/test_sandbox_docker_integration.py tests/test_bash_sandbox_cwd.py tests/test_file_ops_path_resolution.py tests/test_sandbox_docker_provider.py tests/test_sandbox_path_leak.py tests/test_sandbox_engine.py tests/test_host_paths.py tests/test_fork_prompt_cwd.py tests/test_orchestrator_prompt.py tests/test_compaction_artifacts.py tests/test_skill_paths.py tests/test_tool_provider_document_reads.py`
- `uv run pytest tests/test_sandbox_preflight.py tests/test_tool_provider_document_reads.py tests/test_bash_sandbox_cwd.py tests/test_file_ops_path_resolution.py tests/test_sandbox_path_leak.py tests/test_sandbox_docker_provider.py tests/test_sandbox_docker_integration.py tests/test_host_paths.py tests/test_server_health.py tests/test_server_frontend.py tests/test_sandbox_engine.py tests/test_fork_prompt_cwd.py tests/test_orchestrator_prompt.py tests/test_compaction_artifacts.py tests/test_skill_paths.py -q`

结果：118 passed, 2 skipped。
