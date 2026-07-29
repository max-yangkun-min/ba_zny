# Blade Agent Kit Python

Python SDK for Blade Agent Server. The SDK is async-only and uses API tokens created from the web app.

## Install

```bash
pip install blade-agent-kit
```

For local repository examples, run scripts from the repository root:

```bash
uv run python examples/python/scripts/quickstart.py
```

## Create Token

1. Start Blade Agent Server and Web.
2. Open the web app `/env` page.
3. Create an API token. The token starts with `sk-blade-`.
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

For long-running chats, `BladeAgentClient(..., reconnect_grace_seconds=30)` controls
how long an active subscription waits for Socket.IO reconnection before surfacing a
disconnect error. It is independent of the REST `timeout` argument.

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
