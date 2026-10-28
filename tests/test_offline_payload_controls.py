"""The maintenance unit boundary must not discard accepted observations."""
from types import SimpleNamespace

import pytest

from tests._helpers.app_runtime import bind_offline_maintenance_port


@pytest.mark.asyncio
async def test_empty_observation_owner_rejects_writes_and_populated_stores(monkeypatch):
    records = []
    store = SimpleNamespace(list_payloads=lambda _sid: records)
    store.set_transport = lambda transport: setattr(store, "transport", transport)
    engine = SimpleNamespace(
        session_manager=SimpleNamespace(),
        runner=SimpleNamespace(state=None, maintain_session=None, submit=None, answer=None),
        _payload_log_store=store,
    )
    bind_offline_maintenance_port(engine, monkeypatch)
    assert await store.transport.request("payloads/flush", {"session_id": "s1"}) == {"ok": True}
    assert await store.transport.request("payloads/purge", {"session_id": "s1"}) == {"ok": True}
    with pytest.raises(AssertionError, match="completed"):
        await store.transport.request("payloads/completed", {"session_id": "s1"})
    records.append({"id": "accepted"})
    with pytest.raises(AssertionError, match="real go_payload_store"):
        await store.transport.request("payloads/purge", {"session_id": "s1"})
