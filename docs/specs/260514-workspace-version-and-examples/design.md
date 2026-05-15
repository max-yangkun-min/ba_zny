# 技术设计

## 架构概览

两个独立功能，分别落在 `host/sessions` 与 `server`：

```
┌─────────────────────────────────────────────────────────────┐
│ 需求 1: Workspace 版本号                                       │
│                                                              │
│  SessionManager                                              │
│    ├─ CURRENT_WORKSPACE_VERSION = 1                          │
│    ├─ workspace_version_file(session_id)                     │
│    ├─ read_workspace_version(session_id) -> int              │
│    ├─ write_workspace_version(session_id) (heal 时调用)       │
│    └─ WorkspaceVersionTooNewError                            │
│                                                              │
│  heal_session_layout() → 新增写 version 文件（不覆盖）          │
│  history_store() / assert_modern_layout() → 读取并校验上限    │
└─────────────────────────────────────────────────────────────┘

┌─────────────────────────────────────────────────────────────┐
│ 需求 2: 示例 Session 自动导入                                  │
│                                                              │
│  Config:                                                     │
│    BLADE_EXAMPLE_SESSION_PATHS (env, os.pathsep 分隔)         │
│                                                              │
│  Server:                                                     │
│    host/example_sessions.py  ← 新模块                         │
│      ├─ parse_example_paths(env_value) -> list[Path]         │
│      └─ ensure_user_examples_imported(user_id, engine, deps) │
│                                                              │
│    routes/sessions.py:list_sessions()                        │
│      → 在返回前调用 ensure_user_examples_imported            │
└─────────────────────────────────────────────────────────────┘
```

## 文件清单

### 需求 1（workspace 版本）

- `host/src/blade_agent/host/sessions/manager.py` — 加常量、读写方法、Error 类、在 `heal_session_layout` 中写入版本、在 `assert_modern_layout` 中校验上限
- `tests/test_workspace_version.py` — 新增测试

### 需求 2（示例 Session 自动导入）

- `host/src/blade_agent/host/example_sessions.py` — 新文件：env 解析 + 导入编排
- `server/src/blade_agent/server/routes/_session_import_export.py` — 抽出 `_import_session_zip(zip_path, user_id, engine) -> SessionInfo` 纯函数（不依赖 `UploadFile`），供 HTTP 路由和示例导入复用
- `server/src/blade_agent/server/routes/sessions.py` — 在 `list_sessions` 入口调用 `ensure_user_examples_imported`
- `server/src/blade_agent/server/app.py` 或 `deps.py` — 暴露示例导入所需依赖（engine + user_db + config）
- `tests/test_example_sessions.py` — 新增测试

## 关键决策细节

### D-01 / D-02: 版本号文件

- 路径：`<session_root>/.agent/version`（注意 `.agent` 现在的实际位置是 `<session_root>/workspace/.agent`，根据 `SessionManager.agent_meta_dir()`）
- 内容：单行整数 `1\n`；读取时 `int(text.strip())`
- 写入策略：`heal_session_layout` 末尾，仅当文件不存在时写入。已存在的 Session 在被首次加载时会被自动补齐为 `1` —— 这是合理的，因为现有 Session 实际上就是 v1 布局
- 读取失败（文件不存在/解析失败）→ 返回 `0`，表示 legacy

### D-04: 首次登录时机

- `ensure_user_examples_imported` 的触发点选在 `GET /api/sessions/list`：用户登录后第一个调用，没有更早的"主界面打开"信号
- 实现上做成幂等 + 短路：读 `user_preferences['examples_imported_at']`，非空直接 return
- 写入时机：**导入流程结束后写**（不论部分失败），避免反复重试同一批失败的 zip 拖慢列表接口

### D-05: 导入复用

- 当前 `import_session_archive` 直接吃 `UploadFile`。需要抽出 `_import_session_zip(zip_path: Path, user_id: str, ...)` 内核函数：接收磁盘 zip 路径，解压、写 session_metadata、注册到 SessionIndex、返回 `SessionInfo`
- HTTP 路由继续把 `UploadFile` 落盘到 tmp 后调用该核
- 示例导入直接用磁盘上的 zip 路径调用该核

### D-07: 导入后标记示例

- `sessions` 表新增 `is_example INTEGER NOT NULL DEFAULT 0`，通过 `_ensure_column` 自动补齐旧库
- 每个 zip 导入成功并取得 `session_id` 后，调用 `engine.set_session_example(session_id, True)`
- `intent` 保持 zip metadata 中的原始标题，不再添加 `[示例] ` 前缀
- API list/get 响应透出 `is_example`，前端在标题旁渲染独立的"示例"标签，与置顶排序互不影响

### 错误处理

- 单个 zip 缺失或导入失败 → `logger.warning(...)`，继续下一个
- 全部失败 → 仍写 `examples_imported_at`，避免每次 list_sessions 都重试

## 测试策略

- `test_workspace_version.py`：
  - `test_new_session_writes_version_1`
  - `test_read_returns_zero_when_missing`
  - `test_heal_does_not_overwrite_existing`
  - `test_too_new_version_raises`
- `test_example_sessions.py`：
  - `test_parse_paths_handles_pathsep_and_missing_var`
  - `test_first_call_imports_and_pins`
  - `test_second_call_short_circuits`
  - `test_missing_zip_logged_and_skipped`
  - `test_partial_failure_still_writes_marker`
  - `test_imported_examples_are_tagged`

## 不做的事

- 不写自动迁移（D-02）
- 不新增数据库字段（复用 `user_preferences`）
- 不做导入的并发保护（list_sessions 短时间内被并发调用最多重复导入一次；后续可加进程锁）
- 不在启动期预检 zip 文件
