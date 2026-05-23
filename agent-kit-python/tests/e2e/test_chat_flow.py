from __future__ import annotations

import pytest

from blade_agent_kit import BladeAgentClient


@pytest.mark.e2e
@pytest.mark.asyncio
@pytest.mark.skip(reason="blocked by issue #747")
async def test_chat_flow_with_real_server(server_url: str, api_token: str) -> None:
    async with BladeAgentClient(server_url, token=api_token) as client:
        session = await client.create_session(intent="agent kit e2e")
        seen_turn_start = False
        seen_chat_end = False

        try:
            async for event in client.chat(session.id, message="用一句话回复：你好"):
                if event.kind == "turn:start":
                    seen_turn_start = True
                elif event.kind == "chat:end":
                    seen_chat_end = True
        finally:
            await client.delete_session(session.id)

        assert seen_turn_start
        assert seen_chat_end
