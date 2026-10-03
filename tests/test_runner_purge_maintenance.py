"""The retained callback rechecks the database under the Go-owned purge lock."""
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from fastapi import HTTPException

from blade_agent.server import runner_maintenance


@pytest.mark.asyncio
async def test_purge_refuses_session_recreated_after_go_precheck(monkeypatch):
    cleanup = Mock()
    engine = SimpleNamespace(get_session=lambda sid: SimpleNamespace(id=sid),
                             _purge_deleted_session_files=cleanup)
    monkeypatch.setattr(runner_maintenance.deps, "get_engine", lambda: engine)
    with pytest.raises(HTTPException) as error:
        await runner_maintenance.session_maintenance(
            {"operation": "purge", "session_id": "s1"}, None,
        )
    assert error.value.status_code == 409
    cleanup.assert_not_called()
