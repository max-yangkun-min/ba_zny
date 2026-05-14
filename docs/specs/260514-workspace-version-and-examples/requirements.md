# 需求文档

## 简介

为 Session 工作区引入显式版本号，并支持在用户首次登录时自动导入并置顶预置的示例 Session 压缩包。

## 关键决策

- **D-01**: Session 工作区版本号写在 `<session_root>/.agent/version`，纯文本，单行整数（首版 = `1`），仿 UV 的 `.python-version` 风格。
- **D-02**: 缺失 `version` 文件视为 v0（legacy）；不写自动迁移，加载时按版本走分支兼容。新建 Session 写入当前 `CURRENT_WORKSPACE_VERSION`。
- **D-03**: 新增环境变量 `BLADE_EXAMPLE_SESSION_PATHS`，值为多个 `.zip` 文件路径，使用 `os.pathsep` 分隔（与 `BLADE_SKILL_PATHS` 一致）。
- **D-04**: 每个用户首次进入主界面时触发一次导入；通过 `user_preferences` 表的 `examples_imported_at` 键去重，复用既有 K/V 结构，不新增字段。
- **D-05**: 每个示例 Session 导入后自动置顶（复用 `engine.pin_session`）。
- **D-06**: 启动时不校验示例包；触发导入时若 zip 缺失或解包失败，记录 warning 并跳过该项，不阻塞其他示例和登录流程。

## 需求

### 需求 1 - Session 工作区版本号

**用户故事**：作为开发者，我希望每个 Session 工作区有显式版本号，以便未来工作区格式升级时按历史 Session 的版本号走兼容分支。

#### 验收标准

1. 当 `SessionManager.heal_session_layout()` 执行时，应在 `<session_root>/.agent/version` 写入 `CURRENT_WORKSPACE_VERSION`（整数 `1`）。已存在的版本文件不被覆盖。
2. 当读取 Session 时，应通过新方法 `read_workspace_version(session_id)` 返回 `int`；文件不存在返回 `0`。
3. 当版本号 < `CURRENT_WORKSPACE_VERSION` 时，加载逻辑可在分支处感知到该版本号；当前版本 = 1 时不触发任何分支，仅为未来预留。
4. 当版本号 > `CURRENT_WORKSPACE_VERSION` 时，应抛出 `WorkspaceVersionTooNewError` 并附带提示信息。
5. 单元测试覆盖：新建 Session 写入 version、读取已有 version、缺失文件 → 0、版本号过高抛错。

### 需求 2 - 示例 Session 自动导入

**用户故事**：作为产品经理，我希望部署时通过环境变量配置一组示例 Session 压缩包，新用户首次登录后能直接在置顶列表看到这些示例。

#### 验收标准

1. 当环境变量 `BLADE_EXAMPLE_SESSION_PATHS` 存在且非空时，应解析为 `list[Path]`；为空或未配置时，自动导入逻辑不执行任何操作。
2. 当某 zip 文件路径不存在时，记录 warning 日志，跳过该项，继续处理列表中其余项。
3. 当用户首次访问 `GET /api/sessions/list`（或等价的会话入口）时，检查 `user_preferences['examples_imported_at']`；为空则触发导入流程。
4. 当导入流程触发时，按列表顺序逐个调用现有的 import 逻辑（复用 `_session_import_export.import_session_archive` 内部函数，绕开 HTTP 层），导入完成后调用 `engine.pin_session(session_id, user_id)` 置顶。
5. 当导入流程完成（即使有部分失败）时，写入 `user_preferences['examples_imported_at'] = <ISO 时间戳>`，确保不再重复触发。
6. 单元测试覆盖：环境变量解析、首次触发导入、二次访问不再触发、单个 zip 失败不影响其他、置顶成功。
