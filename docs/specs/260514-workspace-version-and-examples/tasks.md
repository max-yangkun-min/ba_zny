# 实施计划

- [ ] 1. 任务 A：Session 工作区版本号
  - **文件**: `host/src/blade_agent/host/sessions/manager.py`、`tests/test_workspace_version.py`
  - **做什么**: 引入 `CURRENT_WORKSPACE_VERSION` 常量与 `WorkspaceVersionTooNewError`；在 `SessionManager` 加 `workspace_version_file`/`read_workspace_version`/`write_workspace_version` 方法；`heal_session_layout` 末尾写入版本（不覆盖已有）；`assert_modern_layout` 校验版本不超过当前
  - **完成标准**: 4 个单元测试全部通过；`uv run ruff check` 通过；新建 Session 后 `.agent/version` 内容为 `1`
  - **关联决策**: D-01, D-02

- [ ] 2. 任务 B：示例 Session 自动导入
  - **文件**: `host/src/blade_agent/host/example_sessions.py`（新）、`server/src/blade_agent/server/routes/_session_import_export.py`（抽取核函数）、`server/src/blade_agent/server/routes/sessions.py`（list 入口挂钩）、`tests/test_example_sessions.py`
  - **做什么**: 解析 `BLADE_EXAMPLE_SESSION_PATHS`；抽出可复用的 zip 导入核；新增 `ensure_user_examples_imported(user_id, engine, user_db, env_value)`；在 `list_sessions` 路由首行调用；用 `user_preferences['examples_imported_at']` 短路 + 收尾写入
  - **完成标准**: 5 个单元测试全部通过；`uv run ruff check` 通过；手动验证 env 配置一个示例 zip，新用户首次列表请求后能看到置顶
  - **关联决策**: D-03, D-04, D-05, D-06

- [ ] 3. 任务 C：验证 + 文档对齐 + PR
  - **文件**: `docs/specs/260514-workspace-version-and-examples/`、PR 描述
  - **做什么**: 跑 `uv run pytest`、`uv run ruff check`、`pnpm typecheck`；更新 specs 反映最终实现；提交 PR；`/babysit-pr`
  - **完成标准**: 全部检查通过，PR 提交成功
