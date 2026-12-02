"""BladeOsClient 超时默认值与异常日志测试。"""

from __future__ import annotations

import logging

import httpx
import pytest

from blade_agent.services.blade_os_client import BladeOsClient


def test_blade_os_client_default_timeout_is_15s() -> None:
    client = BladeOsClient(base_url="http://bos.local", service_token="tok")
    assert client._timeout == 15.0


@pytest.mark.asyncio
async def test_blade_os_client_logs_error_type_and_timeout_on_empty_read_timeout(
    caplog: pytest.LogCaptureFixture,
) -> None:
    def _raise_timeout(request: httpx.Request) -> httpx.Response:
        raise httpx.ReadTimeout("", request=request)

    client = BladeOsClient(
        base_url="http://bos.local",
        service_token="tok",
        transport=httpx.MockTransport(_raise_timeout),
    )

    with caplog.at_level(logging.WARNING, logger="blade_agent.services.blade_os_client"):
        result = await client.list_deployments()

    assert result.ok is False
    assert result.state == "unreachable"
    assert any(
        "timeout=15.0s" in record.message
        and "error_type=ReadTimeout" in record.message
        and "path=/api/v1/services/managed" in record.message
        for record in caplog.records
    )
