> 会话模板机制及旧字段已退出；本文相关描述仅为历史设计，当前身份与升级方案见 [退出设计](../261012-remove-session-template-fields/design.md)。

# 技术设计 — agent-kit-python 升级

## 架构概览

```
agent-kit-python/
├── pyproject.toml                          # +python-socketio[asyncio_client]
├── README.md                               # 新增，指向 quickstart.py
├── src/blade_agent_kit/
│   ├── __init__.py                         # 重新导出公共 API
│   ├── client.py                           # 全 async BladeAgentClient（REST + Socket.IO）
│   ├── _rest.py                            # 内部：httpx.AsyncClient 包装与响应解析
│   ├── _socket.py                          # 内部：socketio.AsyncClient 包装 + async iterator
│   ├── models.py                           # 响应 dataclass（Session、Checkpoint、...）
│   ├── events.py                           # 事件 dataclass + EventKind Literal + Event union
│   ├── payloads.py                         # 请求 TypedDict（ChatSendPayload、WhatIf 等）
│   ├── errors.py                           # BladeChatError、BladeAuthError 等
│   └── py.typed                            # PEP 561 标记
└── tests/
    ├── test_list_sessions.py               # 现有，改 async
    ├── test_ls_path.py                     # 现有，保留（纯函数）
    ├── test_models.py                      # 新增：dataclass 解析单元测试
    ├── test_chat_iterator.py               # 新增：基于 mock 的 chat 迭代器测试
    └── e2e/
        ├── conftest.py                     # 启动真实 server fixture + 创建 token
        └── test_chat_flow.py               # 端到端 chat 流式断言
```

```
examples/python/scripts/
├── quickstart.py                           # 新增：< 80 行端到端 demo（README 入口）
├── _env.py                                 # 改 async-friendly（返回 async client factory）
├── 00_run_all.py                           # 改 async；末尾跑 quickstart.py
├── 01_health.py ~ 08_checkpoints.py        # 全部改 async
└── 09_socket_subscribe.py                  # 改用 client.subscribe()，不再 import socketio
```

## 关键设计

### 1. BladeAgentClient 公共 API（D-02 / D-03）

```python
class BladeAgentClient:
    def __init__(self, base_url: str, *, token: str | None = None, timeout: float = 60.0) -> None: ...
    async def __aenter__(self) -> "BladeAgentClient": ...
    async def __aexit__(self, *exc) -> None: ...
    async def close(self) -> None: ...

    # REST（async）
    async def health(self) -> dict[str, Any]
    async def list_sessions(self, *, limit=100, offset=0, template_id_prefix=None, q=None) -> list[Session]
    async def get_session(self, session_id: str) -> Session
    async def get_history(self, session_id: str) -> SessionHistory
    async def create_session(self, intent: str = "") -> Session
    async def delete_session(self, session_id: str) -> dict[str, Any]
    async def list_dir(self, session_id: str, dir_path: str = ".") -> list[DirEntry]
    async def get_checkpoints(self, session_id: str) -> Checkpoints

    # Socket.IO（async iterator / context）
    def chat(self, session_id: str, message: str, **opts: Unpack[ChatSendPayload]) -> AsyncIterator[Event]
    def subscribe(self, session_id: str) -> "EventSubscription"  # async with
    async def stop(self, session_id: str) -> None
```

- 构造时 token 缺失立刻 `raise ValueError`。
- `__aenter__` 懒初始化 httpx client；Socket.IO 在首次 `chat()` / `subscribe()` 时连接。
- `close()` 同时关 httpx + Socket.IO 并 cancel 所有挂起订阅。

### 2. Socket.IO 异步迭代器实现要点（D-03，本次最大难点）

核心思路：用 `asyncio.Queue` 在 Socket.IO 回调与 async generator 之间架桥。

```python
class _ChatIterator:
    def __init__(self, sio, session_id, send_payload):
        self._queue: asyncio.Queue[Event | _Sentinel] = asyncio.Queue()
        self._sio = sio
        self._session_id = session_id
        self._send_payload = send_payload
        self._handlers: list[Callable] = []

    async def __aiter__(self) -> AsyncIterator[Event]:
        await self._sio.emit("session:subscribe", {"session_id": self._session_id})
        self._register_handlers()  # turn:start/patch/end, chat:end, system:error
        await self._sio.emit("chat:send", self._send_payload)
        try:
            while True:
                item = await self._queue.get()
                if isinstance(item, _SystemErrorSentinel):
                    raise BladeChatError(item.message)
                yield item
                if item.kind == "chat:end":
                    return
        finally:
            await self._cleanup()  # unregister handlers, leave room
```

- 中途 `break` 触发 generator 的 `aclose()` → `finally` 走 cleanup → 发 `chat:stop` + `session:unsubscribe`。
- 每个事件类型的 handler 闭包形如 `lambda data: queue.put_nowait(TurnPatch.from_payload(data))`，需在 `socketio.AsyncClient` 上用 `sio.on("turn:patch", handler)` 注册并在 cleanup 时 `sio.handlers["/"].pop("turn:patch", None)`（python-socketio 没有官方反注册 API，直接操作 internal 字典是 idiomatic 方案）。
- 仅 yield 属于本 session_id 的事件（payload 含 session_id 时校验）。

### 3. 事件类型层级（D-04）

```python
# events.py
EventKind = Literal["turn:start", "turn:patch", "turn:end", "chat:end", "system:error"]

@dataclass(frozen=True)
class TurnStart:
    kind: Literal["turn:start"] = "turn:start"
    session_id: str
    turn_id: str
    raw: dict[str, Any]

@dataclass(frozen=True)
class TurnPatch:
    kind: Literal["turn:patch"] = "turn:patch"
    session_id: str
    turn_id: str
    sequence: int
    patch_type: str
    data: dict[str, Any]
    raw: dict[str, Any]

# ... TurnEnd, ChatEnd, SystemError 同理

Event = TurnStart | TurnPatch | TurnEnd | ChatEnd | SystemError
```

每个 dataclass 暴露 `from_payload(data: dict) -> Self` classmethod，宽容解析（缺字段用默认值或抛 `ValueError`）。

### 4. 响应模型（D-04）

```python
# models.py
@dataclass(frozen=True)
class Session:
    id: str
    intent: str
    template_id: str | None
    created_at: str
    raw: dict[str, Any]

    @classmethod
    def from_payload(cls, data: dict) -> "Session": ...
```

`list_sessions()` 内部解析 paginated payload，返回 `list[Session]`；保留分页 helper：

```python
@dataclass(frozen=True)
class SessionPage:
    items: list[Session]
    total: int
    limit: int
    offset: int
```

### 5. quickstart.py 骨架（D-07 头牌交付物）

```python
"""End-to-end demo: create session → chat → get final reply → cleanup."""
import asyncio, os
from blade_agent_kit import BladeAgentClient, ChatEnd, TurnEnd

async def main() -> None:
    base_url = os.environ.get("BLADE_AGENT_URL", "http://127.0.0.1:8020")
    token = os.environ["BLADE_AGENT_TOKEN"]

    async with BladeAgentClient(base_url, token=token) as client:
        session = await client.create_session(intent="quickstart demo")
        print(f"created session: {session.id}")

        final_reply = ""
        try:
            async for event in client.chat(session.id, message="用一句话介绍你自己"):
                if event.kind == "turn:patch":
                    # 流式 token
                    delta = event.data.get("delta", "")
                    if delta:
                        print(delta, end="", flush=True)
                elif event.kind == "turn:end":
                    final_reply = event.raw.get("final_text", final_reply)
                elif event.kind == "chat:end":
                    print(f"\n[done: {event.raw.get('status')}]")
        finally:
            await client.delete_session(session.id)

        print(f"\nfinal reply: {final_reply!r}")

if __name__ == "__main__":
    asyncio.run(main())
```

### 6. E2E 测试 fixture 思路

`tests/e2e/conftest.py`：

```python
@pytest.fixture(scope="session")
async def server_url():
    proc = subprocess.Popen([
        "uv", "run", "uvicorn",
        "blade_agent.server.app:create_app", "--factory",
        "--port", "0",  # 实际需要解析 stdout 拿端口；fallback 用固定端口 + lockfile
    ], env={..., "BLADE_AUTH_DEV_BYPASS": "1"})  # dev bypass 让我们能直接生成 token
    # wait for /api/health 200
    yield base_url
    proc.terminate()

@pytest.fixture
async def api_token(server_url) -> str:
    # 通过 /api/user/api-keys 创建（需要 dev 用户登录态）
    ...
```

注意：当前 server 强依赖 OAuth / Casdoor。E2E 实现时可能需要新增一个**测试专用环境变量**绕过登录（如 `BLADE_AUTH_TEST_USER=test`），如发现无现成方案，提 issue 记录并把 E2E 测试 `@pytest.mark.skip("blocked by issue #N")`，不阻塞主交付。

### 7. 依赖增量

`pyproject.toml`：

```toml
dependencies = [
    "httpx>=0.28.1",
    "python-socketio[asyncio_client]>=5.11.0",
]
```

### 8. lint / 类型检查

- `mypy --strict src/blade_agent_kit/`（新增到 CI 或本地命令；socketio 类型可能不全，必要处 `# type: ignore[no-untyped-call]`）
- 既有 `ruff check` 规则继承自项目根 `pyproject.toml`
- 测试用 `pytest-asyncio`，需加入 dev 依赖
