# PR1 实施计划

按垂直切片拆 5 个任务。每个任务独立可验证，完成后原子 commit。

---

- [x] 1. SessionManager 新布局 + 懒检测 + HistoryStore 迁 .blade
  - **文件**:
    - `host/src/blade_agent/host/sessions/manager.py`
    - `host/src/blade_agent/host/sessions/index.py`
    - `host/src/blade_agent/host/sessions/history.py`
    - `host/src/blade_agent/host/sessions/__init__.py`（导出 error）
    - `host/src/blade_agent/host/engine.py`（create_session 调用点、resume/chat 前置校验）
    - `host/src/blade_agent/host/_engine_helpers.py`（get_messages 等前置校验）
    - `tests/test_session_layout.py`（新增）
  - **做什么**:
    - 接口：`session_root` / `user_workspace` / `agent_meta_dir`（= user_workspace/.agent）/ `blade_meta_dir` / `skill_root` / `artifacts_dir` / `history_dir`
    - `create_session` 创建必要子目录
    - `is_legacy_layout` + `LegacySessionLayoutError` + `assert_modern_layout`
    - SessionIndex list 返回带 `legacy: bool`
    - JsonlHistoryStore 路径改到 `.blade/history/`
    - resume/chat/answer/get_messages 入口前置 `assert_modern_layout`
  - **完成标准**:
    - 新 session 目录符合新布局
    - HistoryStore JSONL 落 `.blade/history/`
    - Legacy session 列表 OK、打开 raise
    - `tests/test_session_layout.py` 通过
  - **关联决策**: D-01, D-06, D-08

- [ ] 2. 边界校验 + Sandbox 单卷 + tool provider（含 B-3）
  - **文件**:
    - `host/src/blade_agent/host/sandbox/sandbox.py`
    - `host/src/blade_agent/host/sandbox/docker.py`
    - `host/src/blade_agent/host/sandbox/local.py`
    - `host/src/blade_agent/host/tool_host/bash.py`
    - `host/src/blade_agent/host/tool_host/file_ops.py`
    - `host/src/blade_agent/host/execution/session_runtime.py`
    - `host/src/blade_agent/host/execution/local.py`
    - `host/src/blade_agent/host/engine.py`（cwd 注入、sandbox root 传参）
    - `host/src/blade_agent/host/orchestrator/chat.py`（cwd_display）
    - `tests/test_session_isolation.py`（新增）
    - 既有 `tests/test_bash_sandbox_cwd.py`、`tests/test_file_ops_path_resolution.py`、`tests/test_sandbox_docker_provider.py`、`tests/test_skill_sandbox_integration.py` 适配
  - **做什么**:
    - 新增 inline helper `_resolve_user_path(raw, user_workspace, sandbox_enabled)`：realpath 展开、强制在 user_workspace 内
    - Docker 挂载简化为单卷 `<session>/workspace → /workspace`
    - Sandbox root = user_workspace
    - `ToolCallContext.cwd = user_workspace`
    - Bash `_resolve_cwd`、File `_resolve_path` 调 helper
    - File `_resolve_document_path` 删除（修 B-3）
    - 跨 session 读 + `.blade/` 访问测试（含文档）
  - **完成标准**:
    - 沙盒内 `ls /workspace/.agent` 可见；`ls /workspace/.blade` not found
    - 跨 session 读文本/PDF/docx 拒绝
    - `.blade/` 访问拒绝
    - 所有相关测试通过
  - **关联决策**: D-02, D-03, D-10

- [ ] 3. Skill 路径解耦 + 压缩 artifacts 迁移
  - **文件**:
    - `host/src/blade_agent/host/tool_host/skill.py`
    - `host/src/blade_agent/host/execution/local.py`
    - `host/src/blade_agent/host/execution/langchain_runner.py`
    - `host/src/blade_agent/host/_engine_skills.py`
    - `host/src/blade_agent/host/sessions/context_builder.py`（或压缩实际位置）
    - `host/src/blade_agent/host/skills/registry.py`（session skill 定位）
    - `tests/test_skill_paths.py`（新增）
    - `tests/test_compaction_artifacts.py`（新增）
  - **做什么**:
    - SkillToolProvider / SkillRegistry session skill 定位改用 `SessionManager.skill_root(id)`
    - Skill 执行注入：`cwd = user_workspace`、`SESSION_DIR = user_workspace`、新增 `SKILL_STATE_DIR = .agent/skills/<name>`
    - 压缩 artifacts 落 `.agent/artifacts/<turn>/<call_id>.*`
    - 确保 agent 能通过 Read 读 `.agent/skills/.../SKILL.md` 与 `.agent/artifacts/.../*`
  - **完成标准**:
    - `tests/test_skill_paths.py` + `tests/test_compaction_artifacts.py` 通过
    - 既有 `test_skill_sandbox_integration.py` 适配后通过
  - **关联决策**: D-05, D-07

- [ ] 4. Fork 子 agent prompt 注入 CWD（B-2）
  - **文件**:
    - `host/src/blade_agent/host/_engine_helpers.py`
    - `tests/test_fork_prompt_cwd.py`（新增）
  - **做什么**:
    - `spawn_fork_agent()` 调 `build_prompt()` 补 `cwd` + `sandbox_enabled`
    - 子 `ToolCallContext.cwd` 与 prompt cwd 一致（均 = user_workspace）
  - **完成标准**:
    - Fork 子 agent prompt 含 `<workspace-info>`
    - 测试验证沙盒开关下 cwd 正确
  - **关联决策**: D-09

- [ ] 5. Server 文件 API 对齐
  - **文件**:
    - `server/src/blade_agent/server/routes/sessions.py`
    - `server/src/blade_agent/server/_engine_helpers.py`（若存在）
    - `tests/test_server_files_boundary.py`（新增）
  - **做什么**:
    - `_resolve_sandbox_path` / `get_session_sandbox` 基准 = user_workspace
    - 规则：realpath 在 user_workspace 内
    - ls/files/upload/download-dir/rename/copy/delete 走新边界
    - 访问 `.blade/` 自动 403（物理在外）
    - 允许 `workspace/` 与 `workspace/.agent/`
  - **完成标准**:
    - 任何 server API 无法读到 `.blade/`
    - 可读 `workspace/` 和 `workspace/.agent/`
    - `tests/test_server_files_boundary.py` 通过
  - **关联决策**: D-11

---

## 验证

每任务完成后：
```bash
uv run ruff check core/src/ host/src/ tui/src/ server/src/ tests/
uv run pytest tests/<新测试文件>
```

全部完成后：
```bash
uv run pytest
```

## Commit 风格
- `refactor(session): 引入新目录布局，.agent 内置、.blade 外置`
- `refactor(sandbox): Docker 单卷挂载 user_workspace，工具边界统一`
- `fix(file-ops): 文档 Read 走统一边界（修 B-3）`
- `refactor(skills): 解耦 session skill root，注入 SKILL_STATE_DIR`
- `refactor(compaction): artifacts 落 .agent/artifacts`
- `fix(fork): 补全子 agent 的 workspace-info（修 B-2）`
- `refactor(server): 文件 API 基准对齐 user_workspace`
