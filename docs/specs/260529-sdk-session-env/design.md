# 技术设计文档

## 架构概览

新增「session 级持久化环境变量 `session_env`」贯穿全栈一条线：

```
SDK(Python / TS)
   │  创建时带 env / PUT 修改 env
   ▼
Server REST (routes/sessions.py)
   │  CreateSessionRequest.env  +  PUT /api/sessions/{id}/env
   ▼
Engine (_engine_session_create.py / engine.py)
   │  create_session(session_env=...)  +  set_session_env(...)
   ▼
SessionManager (manager.py)  →  SessionIndex (index.py)
   │  持久化到 sessions 表 session_env TEXT(JSON) 列
   ▼
[工具执行时] deps.py _make_env_resolver
   合并顺序插入 session_env（CLI凭证之上、runtime_env之下）
   ▼
bash.py → CommandRunner → 沙盒
```

**命名约定**：对外（REST 请求体、SDK 方法参数）统一用 `env`；内部存储与数据结构用 `session_env`，与 `runtime_env` 明确区分。

## 关键设计点

### 1. 持久化（D-02）

- 在 `host/sessions/index.py` 的 `_ensure_schema()` 中用现有 `_ensure_column("session_env", "TEXT")` 平滑加列，向后兼容旧库。
- `SessionInfo` 加 `session_env: dict[str, str]` 字段（默认空 dict）。
- `_SELECT_COLUMNS` 增加 `session_env`，行解析处把 JSON 文本反序列化为 dict（空/NULL → `{}`）。
- `create()` 增加 `session_env` 参数，写入时 JSON 序列化。
- 新增 `update_session_env(session_id, env)` 方法：JSON 序列化后整列覆盖（全量替换语义），并刷新 `updated_at`。
- session 删除时整行删除，`session_env` 自动随之清理，无需额外逻辑。

### 2. 合并优先级（D-03）

在 `server/deps.py` 的 `_make_env_resolver.resolve()` 中，于 `compose_blade_cli_env(user_id)` 之后、`runtime_store.get(session_id)` 之前，插入 `session_env`：

```
平台global → 用户global → 用户skill → Blade CLI凭证 → session_env → runtime_env
```

`session_env` 从该 session 的持久化记录读取（通过 engine / session_manager 取 `SessionInfo.session_env`）。注意 `resolve` 每次工具调用都会执行，读取应轻量——若 `_resolve_session_user_id` 内部已取到 SessionInfo，优先复用，避免重复查询。更新 `resolve` 的 docstring 反映新的合并顺序。

### 3. 校验复用（D-07）

现有 `runtime_env` 校验在 `server/socketio_handlers.py` 的 `_coerce_runtime_env`（key 正则、条数、长度、NUL）。需要被创建路由和 PUT 路由共用——将该校验逻辑抽取到一个共享位置（如 `server/deps.py` 或新建小模块），`socketio_handlers.py` 改为引用，`routes/sessions.py` 同样引用。`session_env` 与 `runtime_env` 沿用同一套规则与上限。

### 4. 修改 API（D-04）

新增 `PUT /api/sessions/{session_id}/env`：
- 鉴权 + ownership 校验，复用现有 `_get_owned_session(engine, session_id, user_id)` 模式（参考同文件 PATCH /sharing、/memory 路由）。
- 请求体 `{ "env": { ... } }`，校验后调 `engine.set_session_env(session_id, env)`，全量替换。

## 文件清单

### host
- `host/src/blade_agent/host/sessions/index.py`
  - `SessionInfo` 加 `session_env` 字段；`_ensure_schema` 加列；`_SELECT_COLUMNS` 与行解析；`create()` 加参数；新增 `update_session_env()`。
- `host/src/blade_agent/host/sessions/manager.py`
  - `create_session()` 透传 `session_env`；按需转发更新调用。
- `host/src/blade_agent/host/_engine_session_create.py`
  - `create_session()` 加 `session_env` 参数透传给 manager。
- `host/src/blade_agent/host/engine.py`
  - 新增 `set_session_env(session_id, env)`（转发 index/manager）；确保 deps 能取到 `SessionInfo.session_env`。

### server
- `server/src/blade_agent/server/routes/sessions.py`
  - `CreateSessionRequest` 加 `env` 字段并透传给 `engine.create_session`；新增 `SetSessionEnvRequest` 与 `PUT /api/sessions/{id}/env` 路由。
- `server/src/blade_agent/server/deps.py`
  - `_make_env_resolver.resolve()` 插入 `session_env` 合并层；更新 docstring。
- `server/src/blade_agent/server/socketio_handlers.py`
  - 共享校验抽取后改为引用（仅重构，行为不变）。
- `server/src/blade_agent/server/env_validation.py`（新建）
  - 抽取 `coerce_runtime_env`（key 正则、条数、长度、NUL 校验），供 socketio 与 sessions 路由共用。
- `server/src/blade_agent/server/routes/sessions_helpers.py`
  - `_session_to_dict` 对 owner 返回 `env` 字段（GET session 可读回已注入的 session_env）。

### agent-kit-python（Python SDK）
- `agent-kit-python/src/blade_agent_kit/payloads.py`
  - `CreateSessionPayload` 加 `env: NotRequired[dict[str, str]]`。
- `agent-kit-python/src/blade_agent_kit/client.py`
  - `create_session` 已是 `**payload` 透传，env 自动可用；新增 `set_session_env(session_id, env)` 方法（走 REST PUT）。
- `agent-kit-python/src/blade_agent_kit/_rest.py`
  - 若无 PUT 能力则补充。

### web（TS SDK）
- `web/packages/agent-kit/src/client/resources/sessions.ts`
  - `CreateSessionRequest` 加 `env`；`toCreateSessionPayload` 带上 env；新增 `setSessionEnv(sessionId, env)` 方法（PUT）。
- `web/packages/agent-kit/src/client/types/rest.ts`
  - 由 `pnpm --filter @blade-hq/agent-kit gen-types` 重新生成（需要后端先起；CI 校验无 diff）。

### tests
- `tests/test_user_env_injection.py`
  - 新增：创建时注入 session_env 并生效；优先级（覆盖 platform/user/CLI 凭证，被 runtime_env 覆盖）；PUT 全量替换；持久化（重新读 index 仍在）。

## 测试策略

- 后端：扩展 `tests/test_user_env_injection.py`，覆盖注入、优先级、全量替换、持久化四类用例。
- 校验：`uv run pytest tests/test_user_env_injection.py`；`uv run ruff check`；前端 `pnpm --filter @blade-hq/agent-kit typecheck` + `lint`；类型 codegen 无 diff。

## 安全考虑

- `session_env` 允许覆盖 `BLADE_API_URL` / `BLADE_API_TOKEN`（D-03，用户明确选择）。覆盖系统凭证可能导致 agent 无法回连后端——这是调用方的责任，在 `resolve` docstring 与 PUT 路由处以注释说明风险，不做硬性拦截。
- PUT 修改必须经过 ownership 校验，防止跨用户篡改他人 session 的 env。
- env 值可能含敏感信息，沿用现有 `/api/env` 的脱敏惯例，不在日志中明文打印。

## 行数约束

注意单个 Python 文件不超过 1500 行（CI 强制）。`index.py`、`routes/sessions.py` 改动后若逼近上限需拆分；预计本次新增量小，不触发。
