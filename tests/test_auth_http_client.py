from __future__ import annotations

import pytest

from blade_agent.server import auth_setup


@pytest.mark.asyncio
async def test_oauth_http_client_is_shared_and_uses_long_read_timeout() -> None:
    await auth_setup.close_auth()

    first = auth_setup._get_auth_http_client()
    second = auth_setup._get_auth_http_client()

    assert first is second
    assert first.timeout.connect == 60.0
    assert first.timeout.read == 60.0
    assert first.timeout.write == 60.0
    assert first.timeout.pool == 60.0
    assert auth_setup._OAUTH_HTTP_LIMITS.max_connections == 20
    assert auth_setup._OAUTH_HTTP_LIMITS.max_keepalive_connections == 20

    await auth_setup.close_auth()
