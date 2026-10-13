# Blade Agent Kit Python

Python SDK for Blade Agent Server. The SDK is async-only and uses API tokens created from the web app.

## Install

```bash
pip install blade-agent-kit
```

This installs the current long-term support (LTS) release, which is what offline on-site
deployments run. To follow the two-week public release line, use `pip install --pre blade-agent-kit`.

The safest approach is to read `GET /api/version` from the server you target and pin that exact
version — PyPI's default resolution does not necessarily match the environment you deploy to.

For local repository examples, run scripts from the repository root:

```bash
uv run python examples/python/scripts/quickstart.py
```

## Create Token

1. Start Blade Agent Server and Web.
2. In the web app, open Settings → API Keys.
3. Create an API key. The key starts with `sk-blade-`.
4. Export the token before running examples:

```bash
export BLADE_AGENT_URL=http://127.0.0.1:8020
export BLADE_AGENT_TOKEN=sk-blade-your-token
```

## Quickstart

```python
import asyncio
import os
from blade_agent_kit import BladeAgentClient


async def main() -> None:
    base_url = os.environ.get("BLADE_AGENT_URL", "http://127.0.0.1:8020")
    token = os.environ["BLADE_AGENT_TOKEN"]

    async with BladeAgentClient(base_url, token=token) as client:
        session = await client.create_session(intent="AgentKit quickstart")
        try:
            async for event in client.chat(session.id, message="用一句话介绍你自己"):
                print(event.kind, event.raw)
        finally:
            await client.delete_session(session.id)


asyncio.run(main())
```

The complete README entry example is `examples/python/scripts/quickstart.py`.

## 升级已有沙盒会话配置

```python
current = await client.get_session_configuration(session_id)
applied = await client.update_session_configuration(session_id, {
    "version": "pa-2026-10-12",
    "expected_revision": current["revision"],
    "session_solution_asset_id": new_solution_asset_id,
    "biz_role_id": "main",
    "mcp_sources": [{
        "id": "personal-assistant",
        "url": "https://adapter.example.com/mcp",
        "include_tools": ["send_user_message", "delegate_task"],
    }],
    "memory_enabled": True,
    "skip_confirmations": True,
})
```

对应 `GET/PATCH /api/sessions/{id}/configuration`，请求类型为
`UpdateSessionConfigurationPayload`。省略字段保留，数组和对象整体替换；会话执行中返回
409，轮次结束后重试。全套配置校验成功后一起生效，下一轮使用新配置，保留历史、摘要、
用户文件和非方案技能，不重跑初始化。当前版本同一请求重复提交安全，已被后续升级覆盖的版本返回 409，同版本不同请求报
冲突。查询返回有效配置、升级版本和 revision，不返回凭据。
配置升级只追加 Context，已有模型消息前缀保持原样；模型或 eager 工具 schema 变化允许缓存失效。

字段、空值、MCP 凭据与支持范围的完整约定见
[agent-client 配置升级文档](../web/packages/agent-client/README.md#升级已有会话的全套配置)。

For long-running chats, `BladeAgentClient(..., reconnect_grace_seconds=30)` controls
how long an active subscription waits for Socket.IO reconnection before surfacing a
disconnect error. It is independent of the REST `timeout` argument.

## Let users sign in instead of pasting a token

If your app runs in a browser, the user does not need to create a token by hand.
The page opens `<base_url>/api/auth/sdk/authorize`, the user clicks "allow", and the
callback posts a one-time `code` back. Send that `code` to your Python backend and
exchange it there, so the token never reaches the browser:

```python
from blade_agent_kit import exchange_code

token = await exchange_code(
    base_url,
    code=code,
    state=state,
    # Must match the origin used to start the authorization.
    client_origin="http://192.168.1.9:5173",
)
print(token.access_token)  # sk-blade-v3-...
```

The same token also works with the platform model service, so an app that only needs
an LLM does not have to ask for a separate model key. Read the address and the model
list from the catalog instead of hardcoding them - the gateway port differs between
deployments:

```python
catalog = await client.list_models()
print(catalog.base_url, catalog.default)
```

## Application context and business CLI

Install the application's own Python or Linux executable CLI under its business
command name, then pass a fresh context snapshot with each message:

```python
async with BladeAgentClient(base_url, token=token) as client:
    session = await client.create_session(intent="Library assistant")
    await client.attach_app_cli(
        session.id,
        command="library",
        runtime="python",
        source="library_cli.py",
    )

    async for event in client.chat(
        session.id,
        "Do I have any overdue books?",
        app_context={
            "route": "/books",
            "selectedBookId": selected_book_id,
        },
    ):
        print(event.kind, event.raw)
```

The agent calls `library` directly through Bash; it is not a `blade` subcommand.
Use `runtime="executable"` for a Linux executable such as a Go build. Python
applications pass `app_context` explicitly to `chat`, or through
`RunOptions(app_context=...)` for `run`; the SDK does not track Python variables.

### Anonymous sessions

Creating an anonymous session requires an authenticated client. It uses an independent persistent sandbox and does not inherit the creator's files, memory, environment variables or account credentials. The UUID link grants access to that session; keep it private.

```python
async with BladeAgentClient(base_url, token=user_pat) as account:
    session = await account.create_session(anonymous=True)
    print(f"{base_url}/anonymous/{session.id}")
    async with account.for_anonymous_session(session.id) as visitor:
        history = await visitor.get_history(session.id)
```

The anonymous client can access that session and its socket events. It cannot create another session or access account resources. Anonymous sessions currently support sandbox only and are retained without automatic cleanup.

Each account may retain up to 6 anonymous sessions. Creation returns HTTP 409 at the limit. Use the authenticated account client to call `list_anonymous_sessions()` and `delete_anonymous_session(session_id)`. Deletion removes the sandbox, files and history and invalidates the link; visitors cannot manage sessions.
