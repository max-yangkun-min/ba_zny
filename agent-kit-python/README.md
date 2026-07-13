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
