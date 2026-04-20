# 实施计划：PR3 路径处理 facade

按垂直切片拆分 4 个任务，每个任务完成后独立验证 + 原子 commit。

- [ ] 1. 新建 `host/paths.py` facade + 单元测试
  - **文件**：`host/src/blade_agent/host/paths.py`（新增）、`tests/test_host_paths.py`（新增）
  - **做什么**：按 design.md「模块与数据结构」章节实现 `ResolvedWorkspacePath`（frozen + slots + eq=False，含 `as_host_path` / `as_sandbox_path` / `as_display` / `differs_from`）、`resolve_tool_path`、`to_display_cwd`、`PathOutsideWorkspaceError`。核心边界校验复用 `tool_host/_path_resolution._resolve_user_path`
  - **完成标准**：`uv run pytest tests/test_host_paths.py` 全绿；覆盖 design.md「测试策略」中列出的所有 `resolve_tool_path` 和 `as_sandbox_path` / `as_display` / `to_display_cwd` 场景
  - **关联决策**：D-01, D-02, D-07；采纳 review #2, #7

- [x] 2. 迁移 `tool_host/bash.py` 和 `file_ops.py` 到 facade
  - **文件**：
    - `host/src/blade_agent/host/tool_host/bash.py`
    - `host/src/blade_agent/host/tool_host/file_ops.py`
  - **做什么**：按 design.md「调用点迁移清单」重构所有路径解析点。bash.py 删除 `_display_cwd`、`_cwd_differs` 两个本地辅助，改用 `ResolvedWorkspacePath.as_display()` 和 `.differs_from()`。file_ops.py `_resolve_path` 和 `_validate_planning_write_path`（第 191 行！）都改走 facade，异常类型统一为 `PathOutsideWorkspaceError`
  - **完成标准**：`uv run pytest tests/test_bash_tool.py tests/test_file_ops.py`（或等价路径）全绿；`uv run ruff check host/src/blade_agent/host/tool_host/`；grep `_resolve_user_path` 在 `tool_host/` 下只剩 `_path_resolution.py` 自身和 facade 内部 import
  - **关联决策**：D-02；采纳 review #2, #3

- [x] 3. 迁移 `orchestrator/` + `_engine_helpers.py` + 提示词文案
  - **文件**：
    - `host/src/blade_agent/host/orchestrator/chat.py`
    - `host/src/blade_agent/host/orchestrator/prompt.py`
    - `host/src/blade_agent/host/_engine_helpers.py`
  - **做什么**：
    - `chat.py:832` cwd_display 改用 `to_display_cwd()`
    - `chat.py:183-199` 图片附件**保持不动**（design 已明确）
    - `_engine_helpers.py:214` fork cwd 改用 `to_display_cwd()`
    - `prompt.py:_build_cwd_info` 签名不变，只更新两段文案（按 design 「最终文案」章节）
  - **完成标准**：`uv run pytest tests/test_prompt_builder.py tests/test_chat_orchestrator.py`（或等价）全绿；手动启动 TUI 看 `<workspace-info>` 文案符合 design
  - **关联决策**：D-06；采纳 review #4, #5

- [ ] 4. CLAUDE.md 约定 + 全量验证
  - **文件**：`CLAUDE.md`
  - **做什么**：按 design.md「CLAUDE.md 新增约定」章节在「关键约定」段末尾增加一条规则
  - **完成标准**：
    - `uv run pytest`（全量）全绿
    - `uv run ruff check core/src/ tui/src/ server/src/ host/src/ tests/`
    - 手动 TUI 冒烟：沙盒 + 非沙盒各启动一次会话，跑一个 Read / Bash / BgBash，看 cwd 显示正常
    - `grep -r "_resolve_user_path" host/src/blade_agent/host/ --include="*.py"` 确认已收敛
  - **关联决策**：D-05

## 任务外

- `_document_readers.py` 的 subprocess 迁移：**不在本 PR**，CLAUDE.md 注明为临时例外，后续开 issue 跟进
- AST/regex CI 脚本：**已砍掉**（D-05）
- core 协议签名变更：**不涉及**（D-01）
