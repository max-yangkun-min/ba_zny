> 会话模板机制及旧字段已退出；本文相关描述仅为历史设计，当前身份与升级方案见 [退出设计](../261012-remove-session-template-fields/design.md)。

# 需求文档 — agent-kit-python 升级：Socket.IO + 类型安全 + Token 认证

## 简介

`agent-kit-python`（PyPI 包名 `blade-agent-kit`）目前仅实现了 REST 子集，使用 `dict[str, Any]` 响应，未集成 Socket.IO。`examples/python/scripts/09_socket_subscribe.py` 使用 python-socketio 直接调用，明确标注"not part of official blade-agent-kit PyPI API yet"。

本次升级目标：让外部用户能通过 SDK **真正调起 Blade Agent server 完整能力**（含流式 chat），并通过 examples 升级 + E2E 测试证明这一点。

## 关键决策

- **D-01 认证唯一形态**：SDK 只接受用户 Token（`sk-blade-...`）。构造参数 `token=` 必填或从 `BLADE_AGENT_TOKEN` 读取。无配置文件、无 OAuth 流程、无登录函数。
- **D-02 全异步单 client**：只有一个 `BladeAgentClient`，所有 API 均为 `async def`（REST 用 `httpx.AsyncClient`，Socket.IO 用 `socketio.AsyncClient`）。废弃并移除当前的同步 `BladeAgentClient`，不保留向后兼容（项目尚未发布）。
- **D-03 Socket.IO 用 async iterator**：核心 API 形态 `async for event in client.chat(session_id, message=...):` 流出强类型事件（`TurnStart` / `TurnPatch` / `TurnEnd` / `ChatEnd` / `SystemError`），遇 `chat:end` 或 fatal error 自动结束迭代。订阅独立可用：`async with client.subscribe(session_id) as stream: async for ev in stream:`。
- **D-04 类型方案**：dataclass（响应模型，frozen=True）+ TypedDict（请求 payload / Socket.IO event payload，允许 `NotRequired`），零额外运行时依赖。响应 dataclass 提供 `.raw: dict` 字段保留原始 JSON，便于 schema 演进时 fallback。
- **D-05 dogfooding 路径**：项目内部不消费 SDK（server 直接 import host 更直接）。dogfooding 通过两个渠道证明：(a) 升级 `examples/python/scripts/` 全部走 SDK 且全部 async，(b) 新增 E2E 测试套件 `agent-kit-python/tests/e2e/` 在真实 server 上端到端验证 token→subscribe→chat→事件流。
- **D-06 SDK 内部不支持"跳过认证"模式**：Token 必填。Server 内部 dogfooding 场景已确认放弃。
- **D-07 头牌交付物 = 单脚本端到端 demo**：`examples/python/scripts/quickstart.py` 一个文件跑通"读 token → 创建 session → 发送对话 → 流式接收事件 → 打印智能体最终回复 → 清理 session"完整链路。这是判定本次升级是否成功的核心 demo，README 要直接指向它。

## 需求

### 需求 1 — Token 认证

**用户故事：** 作为外部 Python 开发者，我想用 web 上创建的 API Token 直接初始化 SDK，无需任何额外配置。

#### 验收标准

1. 当用户调用 `BladeAgentClient(base_url, token="sk-blade-...")` 时，SDK 应将 token 以 `Authorization: Bearer <token>` 添加到所有 REST 请求 header，并以 `auth={"token": token}` 传给 Socket.IO 连接。
2. 当未传 `token` 参数且环境变量 `BLADE_AGENT_TOKEN` 存在时，SDK 应自动读取该变量。
3. 当 token 完全缺失时，构造客户端应抛 `ValueError("token is required: pass token= or set BLADE_AGENT_TOKEN")`。
4. 当 token 在 server 端无效时，REST 请求应正常抛 `httpx.HTTPStatusError` 401；Socket.IO `connect()` 应抛 `socketio.exceptions.ConnectionError`。
5. SDK 不暴露任何同步 API（不再有同步 `BladeAgentClient`）；所有方法均为 `async def`，使用 `async with BladeAgentClient(...) as client:` 管理生命周期。

### 需求 2 — Socket.IO 异步流式 chat

**用户故事：** 作为开发者，我想用一次 `async for` 循环消费会话的所有流式 turn 事件。

#### 验收标准

1. 当用户调用 `async for event in client.chat(session_id, message="hi"):` 时，SDK 应建立 Socket.IO 连接（如未连接）、订阅该会话、发出 `chat:send`、按到达顺序 yield 强类型事件。
2. 当收到 `chat:end` 事件时，迭代器应 yield 该事件后自动结束（不再阻塞）。
3. 当收到 `system:error` 事件时，迭代器应 yield `SystemError` 事件后抛 `BladeChatError(message)`。
4. 当用户在迭代中 `break` 退出时，SDK 应自动发出 `chat:stop` 并清理订阅，不留下挂起任务。
5. 当用户单独订阅时，`async with client.subscribe(session_id) as stream:` 应只接收事件、不发送消息。

### 需求 3 — 类型安全的响应与事件

**用户故事：** 作为开发者，IDE 应当能为我自动补全响应字段，且 mypy 在我访问不存在字段时报错。

#### 验收标准

1. 当用户调用 `client.list_sessions()` 时，返回类型应为 `list[Session]`（dataclass），每项暴露 `id: str`, `intent: str`, `template_id: str | None`, `created_at: str`, `raw: dict[str, Any]`。
2. 当用户调用 `client.create_session(intent="...")` 时，返回 `Session` dataclass。
3. 当用户构造 `chat:send` 参数时，可使用 `ChatSendPayload` TypedDict（含 `NotRequired[Literal["planning","executing"]]` mode 等）。
4. 当事件流 yield 时，事件类型为 `TurnStart | TurnPatch | TurnEnd | ChatEnd | SystemError` 的 union，每种事件是单独的 dataclass，公共字段 `kind: Literal[...]` 用于 narrowing。
5. SDK 应通过 `mypy --strict agent-kit-python/src/` 检查（除显式 `# type: ignore` 第三方 stub 缺失处）。

### 需求 4 — examples 升级证明可用性

**用户故事：** 作为新用户，我应该能 clone 仓库、设置 token、运行**一个**脚本就看到端到端流程跑通，从 session 创建到拿到智能体最终回复。

#### 验收标准

1. 当用户运行 `examples/python/scripts/quickstart.py` 时，脚本应在一个 `asyncio.run(main())` 内完成：
   - (a) 从环境变量读取 base url + token
   - (b) 调用 `client.create_session(intent="...")`
   - (c) 使用 `async for event in client.chat(session_id, message="...")` 接收流式事件
   - (d) 打印每个事件的简要摘要（kind + 关键字段）
   - (e) 流结束后，从最后的 `TurnEnd` / `ChatEnd` 提取并打印**智能体最终回复文本**
   - (f) 调用 `client.delete_session(session_id)` 清理
2. `quickstart.py` 必须 < 80 行，可读性优先（这是 README 的入口示例）。
3. 现有的 `01_health.py` ~ `09_socket_subscribe.py` 全部改造为 async（用 `asyncio.run`），且 `09_socket_subscribe.py` 改用 `client.subscribe()`，不再直接 `import socketio`。
4. `00_run_all.py` 顺序执行所有脚本，最后跑 `quickstart.py` 验证端到端链路。
5. examples 目录下除 SDK 内部外，无任何 `import socketio` 出现。

### 需求 5 — E2E 测试套件

**用户故事：** 作为维护者，我想有可重复执行的端到端测试，证明 SDK 在真实 server 上能完整跑通。

#### 验收标准

1. 当存在 `agent-kit-python/tests/e2e/test_chat_flow.py` 时，测试用例应覆盖：（a）通过 `POST /api/user/api-keys/` 创建 token、（b）用该 token 构造 SDK、（c）创建 session、（d）`async for` 流式 chat 并断言至少收到一个 `TurnStart` 和一个 `ChatEnd` 事件、（e）删除 session。
2. E2E 测试应标记 `@pytest.mark.e2e`，默认 pytest 跳过；只有 `uv run pytest -m e2e` 才执行。
3. E2E 测试应使用 `pytest fixture` 启动一个真实 server 子进程（端口随机），并在结束时关停。
4. `uv run pytest`（默认）通过率不变；`uv run pytest -m e2e` 在本地能跑通至少一个完整流程。

## 范围外（明确不做）

- 不动 `server/` / `core/` / `host/` / `web/` / `tui/` 的源代码（SDK 只消费现有 API/事件）。
- 不支持 OAuth 浏览器登录流程（Token 已能覆盖外部使用场景）。
- 不在 server 内部 dogfooding SDK。
- 不实现 `vibe:logs:*` / `asr:*` 等专用事件（本次只覆盖 chat 核心流）。
