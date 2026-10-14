"""Runtime execution binding rejects a different owner's session."""

from types import SimpleNamespace
from unittest.mock import Mock

from fastapi import HTTPException
import pytest

from blade_agent.server import deps
from blade_agent.server.routes import internal_runner


@pytest.mark.asyncio
async def test_execution_binding_rejects_other_owner_before_provider(monkeypatch):
    runtime = Mock(
        side_effect=AssertionError("must not resolve another user's provider")
    )
    index = Mock(
        side_effect=AssertionError("must not read another user's runtime binding")
    )
    engine = SimpleNamespace(
        get_session=lambda _: SimpleNamespace(user_id="bob"),
        _execution_runtime=SimpleNamespace(runtime_for_session=runtime),
    )
    monkeypatch.setattr(deps, "get_session_runtime_index", index)
    with pytest.raises(HTTPException) as error:
        await internal_runner.get_execution_binding(
            internal_runner.RunLookup(session_id="s1", user_id="alice"), engine=engine
        )
    assert error.value.status_code == 404
    runtime.assert_not_called()
    index.assert_not_called()
