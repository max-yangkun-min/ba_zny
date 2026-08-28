from __future__ import annotations

import pytest

from blade_agent.server.asr.base import AsrCallbacks
from blade_agent.server.asr.volcengine import VolcengineAsrBridge, VolcengineAsrConfig


async def _noop_text(_: str) -> None:
    pass


async def _noop_error(_: str) -> None:
    pass


async def _noop_closed() -> None:
    pass


CALLBACKS = AsrCallbacks(
    on_partial=_noop_text,
    on_final=_noop_text,
    on_error=_noop_error,
    on_closed=_noop_closed,
)


@pytest.mark.asyncio
async def test_start_redacts_endpoint_from_connection_error(monkeypatch, caplog) -> None:
    endpoint = "wss://user:secret@example.invalid/asr?token=secret"

    async def fail_connect(*_args, **_kwargs):
        raise ValueError(f"invalid URI: {endpoint}")

    import blade_agent.server.asr.volcengine as volcengine

    monkeypatch.setattr(volcengine.websockets, "connect", fail_connect)
    bridge = VolcengineAsrBridge(
        VolcengineAsrConfig(api_key="api-key", endpoint=endpoint), CALLBACKS
    )

    with caplog.at_level("WARNING"), pytest.raises(RuntimeError) as raised:
        await bridge.start()

    assert str(raised.value) == "无法连接豆包 Seed-ASR 服务"
    assert endpoint not in caplog.text
    assert "secret" not in caplog.text
