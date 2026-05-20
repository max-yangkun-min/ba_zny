# 技术设计：AgentKit

需求追溯见 [requirements.md](./requirements.md)；实施状态见 [tasks.md](./tasks.md)。

## 1. 架构概览

```mermaid
flowchart TB
  subgraph npm [npm]
    kit["@bladeai/agent-kit"]
    core["@bladeai/agent-core"]
    kit --> core
  end
  subgraph app [blade-agent Web]
    web["apps/web"]
    web --> kit
  end
  subgraph py [Python]
    pak["blade-agent-kit REST"]
  end
  srv["FastAPI + Socket.IO server"]
  core --> srv
  pak --> srv
```

- **Dogfood**：`apps/web` 只依赖 `@bladeai/agent-kit`；实现包为 `@bladeai/agent-core`（`web/packages/core`），由 kit 子路径再导出。
- **Python**：`agent-kit-python/` workspace 包，仅 HTTP，无 Socket.IO v1。

## 2. npm 包结构

| 子路径 | 用途 |
|--------|------|
| `@bladeai/agent-kit` | 与 `@bladeai/agent-core` 主入口等价（全量导出） |
| `@bladeai/agent-kit/client` | `configureClient`、`apiFetch`、`getAuthedUrl`、`ClientAuthConfig` 等 |
| `@bladeai/agent-kit/react` | `AgentKitProvider` 与常用 hooks（可扩展） |
| `@bladeai/agent-kit/ui` | `@bladeai/agent-core/chat` 再导出 |
| `@bladeai/agent-kit/chat` / `plan` / `api/licenses` / `api/vibe-coding` | 与历史导入路径对齐 |
| `@bladeai/agent-kit/cards/register` | 卡片注册副作用 |
| `@bladeai/agent-kit/devtools/bridge-devtools` | 开发调试 |
| `@bladeai/agent-kit/session` | 会话列表、历史回溯（`SessionDetail` 等） |
| `@bladeai/agent-kit/workspace` | 工作区文件树（`WorkspaceFilesPanel`、`FileTree`） |

实现目录：`web/packages/agent-kit/`。集成示例见仓库 [`examples/`](../../../examples/README.md)。

## 3. v1 能力边界（IN / OUT）

**纳入（IN）**：会话 CRUD、历史（REST）、前端 Socket.IO 实时、技能/会话技能、附件上传、Plan UI（子路径，与 BA 同源）。

**排除（OUT）**：同页多实例运行时隔离、Python **官方** Socket 客户端、Vue/原生 WC v1、独立 Artifact HTTP API v1、CLI/Webhook。

**v1 对外声明**：前端 SDK **仅支持 React + TypeScript**（`@bladeai/agent-kit`）；iframe 嵌入为并列路径，见 §10 与 [`examples/embed/INTEGRATION_GUIDE.md`](../../../examples/embed/INTEGRATION_GUIDE.md)。

**场景映射**：嵌入（组件/iframe）→ 设计 §10；定制前端 → client/react/ui；后端编排 → §9。

## 4. 鉴权现状（REST / Socket）

### 4.1 REST

- 依赖链：`server/src/blade_agent/server/deps.py` 中 `get_current_auth` → `auth_setup.authenticate_request`（`blade-auth-client`）。
- 常见凭证：`Authorization: Bearer <access_jwt>` 或登录后 Cookie。
- **Query token**：部分路由使用 `get_current_user_id_with_query_token`（`allow_query_token=True`），供 `<img>` / `<iframe>` 等无法带头场景；前端 `getAuthedUrl` 与之对齐（`web/packages/core/src/api/client.ts`）。
- **刷新**：默认路径对 401 会 `POST /api/auth/refresh`（cookie）。若通过 `configureClient({ auth })` 注入自定义凭证且存在 client 层 override，则 **不** 走该 refresh，由宿主处理 401。

### 4.2 Socket.IO

- 握手：`auth_setup.extract_socket_token` 读取握手 `auth.token` 或 Cookie。
- 前端：`web/packages/core/src/api/socket.ts` 通过 `resolveSocketToken()`（来自 `web/packages/core/src/api/auth-resolve.ts`）与 REST 注入统一。

对外 SDK 需同时文档化：**Bearer**、**Cookie**、**query token（仅 §6 所列路由）**。

## 5. Casdoor Keys 与 BA 对接（Gate）

### 5.1 已确认

Casdoor 控制台 **Keys** 提供 AK/SK、类型（组织 / 应用 / 用户等）、过期与状态。官方说明：<https://casdoor.org/docs/key/overview>。

### 5.2 待验证

1. Casdoor Key 能否通过 **OAuth2 Client Credentials** 或文档约定方式，得到 **`blade-auth-client` 可校验的 JWT**（与浏览器用户登录同 verifier）。
2. 该 JWT 是否在 Socket 握手中放入 `auth.token` 即可生效。

### 5.3 原则

不在 BA 重复实现 AK 存储与 UI；若 Key 仅适用于 Casdoor 管理 API，则评估 Client Credentials 或极薄适配层。

### 5.4 验证记录

| 日期 | 结论 | 备注 |
|------|------|------|
| | | |

## 6. REST 契约表（草案）

路径以当前 server 为准；**未**引入 `/api/v1` 别名前，真实前缀如下。

**鉴权**：`Bearer` = `Authorization: Bearer` 或 Cookie；`query` = 支持 `?token=`（`deps.get_current_user_id_with_query_token`）。

### 6.1 健康与配置

| 方法 | 路径 | 鉴权 |
|------|------|------|
| GET | `/api/health` | 无 |
| GET | `/healthz` | 无 |
| GET | `/api/config` | 以代码为准 |
| GET | `/frontend_config/...` | 见 `server/src/blade_agent/server/routes/frontend_config.py` |

### 6.2 认证

| 方法 | 路径 | 鉴权 |
|------|------|------|
| * | `/api/auth/*` | 见 `server/src/blade_agent/server/routes/auth.py` |

### 6.3 会话（核心）

前缀 **`/api/sessions`**（`server/src/blade_agent/server/routes/sessions.py`）。多数为 `Bearer`；**query** 用于部分文件与下载。

| 方法 | 路径片段 | 鉴权 |
|------|----------|------|
| GET | `` | Bearer |
| POST | `` | Bearer |
| GET | `/{session_id}` | Bearer |
| PATCH | `/{session_id}` | Bearer |
| DELETE | `/{session_id}` | Bearer |
| GET | `/{session_id}/messages` | Bearer |
| POST/PATCH | `/{session_id}/replay` | Bearer |
| GET | `/{session_id}/replay/preview` | Bearer |
| GET | `/{session_id}/context-stats` | Bearer |
| GET | `/{session_id}/checkpoints` | Bearer |
| GET | `/{session_id}/history` | Bearer |
| POST | `/tokenize/prompt` | Bearer |
| POST | `/tokenize/messages` | Bearer |
| POST | `/{session_id}/rewind` | Bearer |
| POST | `/{session_id}/compact` | Bearer |
| POST | `/{session_id}/checkout` | Bearer |
| POST | `/{session_id}/switch-branch` | Bearer |
| GET | `/{session_id}/tasks` | Bearer |
| PATCH | `/{session_id}/sharing` | Bearer |
| GET | `/{session_id}/background-tasks` | Bearer |
| GET | `/{session_id}/skill-stats` | Bearer |
| GET | `/{session_id}/skills` | Bearer |
| GET | `/{session_id}/background-tasks/{task_id}` | Bearer |
| POST | `/{session_id}/background-tasks/{task_id}/stop` | Bearer |
| GET | `/{session_id}/ls/{dir_path}` | Bearer；根目录 `dir_path=.` 时 HTTP 客户端须编码为 `%2E`（避免 `/ls/.` 被规范成 `/ls` 导致 404） |
| POST | `/{session_id}/upload/...` | **query** |
| DELETE/POST | `/{session_id}/files/...` | 多为 Bearer；**GET/PUT 文件**以代码为准，常需 **query** |
| GET | `/{session_id}/download-dir/...` | **query** |
| GET | `/{session_id}/export` | **query** |
| POST | `/preview-import` | Bearer |
| POST | `/import` | Bearer |

技能数据部分路由见 `server/src/blade_agent/server/routes/skill_data.py`。

### 6.4 其他常用前缀

是否随 AgentKit 对外导出由产品决定；实现位于：

| 前缀 | 路由模块 |
|------|----------|
| `/api/skills`, `/api/skill-store`, `/api/sessions/.../skills` | `routes/skills.py` |
| `/api/solutions` | `routes/solutions.py` |
| `/api/scenarios` | `routes/scenarios.py` |
| `/api/memories` | `routes/memories.py` |
| `/api/gis` | `routes/gis.py` |
| `/api/env` | `routes/env.py` |
| `/api/licenses` | `routes/licenses.py` |
| `/api/vibe-coding` | `routes/vide_coding.py` |
| `/api/registry/...`、`/api-registry/...` | `routes/registry.py` |
| `/api/sessions/{id}/share` | `routes/share.py`（受环境开关控制） |

OpenAPI/Swagger：`server/src/blade_agent/server/routes/swagger.py`。

## 7. Socket.IO 事件契约（草案）

供 **npm** 与 server 对齐；**Python v1 不包含** Socket.IO 客户端。

**传输**：Socket.IO（websocket）；握手 `auth: { token }` 与 Cookie（§4.2）。

### 7.1 客户端 → 服务端

| 事件 | 用途 |
|------|------|
| `session:subscribe` / `session:unsubscribe` | 订阅会话 |
| `chat:send` | 主对话 |
| `chat:stop` | 中断 |
| `chat:compact` | 整理上下文（ack） |
| `vibe:logs:start` / `vibe:logs:stop` | Vibe 日志 |
| `asr:start` / `asr:audio` / `asr:stop` | 语音识别 |

### 7.2 服务端 → 客户端

| 事件 | 用途 |
|------|------|
| `turn:start` / `turn:patch` / `turn:end` | 轮次投影 |
| `chat:start` / `chat:end` | 流式起止 |
| `task:updated` | 任务 |
| `system:error` | 错误 |
| `replay:input_mismatch` | 回放 |
| `workspace:files_changed` | 文件变更 |
| `system:notification` | 通知 |
| `session:updated` | 会话更新 |
| `vibe:logs:*` | Vibe 下行 |
| `asr:*` | ASR |

**版本**：后续可为 payload 增加可选 `event_version`；当前以 `server/src/blade_agent/server/socketio_handlers.py` 与 `web/packages/core/src/api/socket.ts` 为准。

## 8. 错误模型（现状与目标）

**现状**：FastAPI 默认 `{"detail": ...}`。

**目标（可选）**：`code`、`message`、`details`、`request_id`；可通过全局 `exception_handler` 映射并短期双轨 `detail`。

**SDK**：当前 `apiFetch` 抛 `Error(detail || body)`；可演进为 `AgentKitError`。

## 9. Python 包 `blade-agent-kit`

- **源码**：`agent-kit-python/`，已加入仓库根 `pyproject.toml` 的 `[tool.uv.workspace].members`。
- **打包**：在 `agent-kit-python/` 执行 `uv build`（或仓库根 `uv build --package blade-agent-kit`）；**wheel 输出在仓库根** `dist/`（UV workspace 统一目录，不是 `agent-kit-python/dist/`）。
- **安装**：`uv pip install ./dist/blade_agent_kit-<version>-py3-none-any.whl`（路径相对 `blade-agent/` 根目录）。
- **v1 官方 API**：`BladeAgentClient`（`httpx`），**不包含** Socket.IO 客户端。

| 方法 | REST | 说明 |
|------|------|------|
| `health()` | `GET /api/health` | 连通性 |
| `list_sessions(...)` | `GET /api/sessions` | 返回分页响应中的 `items`（默认 `limit=100`） |
| `list_sessions_page(...)` | `GET /api/sessions` | 完整分页体 `{items,total,limit,offset}` |
| `create_session(intent=...)` | `POST /api/sessions` | 创建会话 |
| `get_session(session_id)` | `GET /api/sessions/{id}` | 会话详情 |
| `delete_session(session_id)` | `DELETE /api/sessions/{id}` | 删除会话 |
| `get_history(session_id)` | `GET /api/sessions/{id}/history` | 历史树 |
| `list_dir(session_id, dir_path=".")` | `GET /api/sessions/{id}/ls/{path}` | 工作区目录；根路径编码见 §6.3 |
| `get_checkpoints(session_id)` | `GET /api/sessions/{id}/checkpoints` | 检查点树 |

**集成示例**：[`examples/README.md`](../../../examples/README.md)；一键验收脚本 `examples/python/scripts/00_run_all.py`（REST 01–08 + Socket 冒烟）；分步脚本 `01`–`09`（`09` 使用 `python-socketio`，**契约参考**，非 PyPI 包 API）。

## 10. 嵌入与安全

- **同源/受控子域**：优先 Cookie。
- **第三方 iframe**：Cookie 受限时常需显式 token（query 或 postMessage 约定）+ **CSP / frame-ancestors**。
- **运维**：`frame-src` 白名单、`frame-ancestors` 白名单、避免长期 refresh 出现在 query。
- **代码入口**：`web/apps/web/src/pages/EmbedView.tsx`（`?mode=embed&session_id=...`）。
- **可运行示例**：[`examples/embed/host-demo.html`](../../../examples/embed/host-demo.html)、[`examples/embed/INTEGRATION_GUIDE.md`](../../../examples/embed/INTEGRATION_GUIDE.md)。
- **CORS**：生产应收紧 `server/src/blade_agent/server/app.py` 当前宽松策略并与产品确认。

场景 0（嵌入）与 npm React SDK 并列；交付物索引见 [`examples/README.md`](../../../examples/README.md)。

## 11. 实现锚点（代码）

| 能力 | 路径 |
|------|------|
| 凭证解析注入 | `web/packages/core/src/api/auth-resolve.ts` |
| HTTP 客户端 | `web/packages/core/src/api/client.ts` |
| Socket 客户端 | `web/packages/core/src/api/socket.ts` |
| React 根包装 | `web/packages/core/src/react/AgentKitProvider.tsx` |
| 对外包 | `web/packages/agent-kit/` |
| Python REST | `agent-kit-python/src/blade_agent_kit/` |
