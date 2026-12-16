import asyncio
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi import HTTPException

from blade_agent.server.catalog_reads import _pending, read_catalog


def test_concurrent_read_isolated_by_user_token_and_parameters():
    async def run():
        release = asyncio.Event()
        started = asyncio.Event()
        calls = 0

        async def load(_):
            nonlocal calls
            calls += 1
            started.set()
            await release.wait()
            return ["one"]

        def get(user="a", token="token", scope="all", kind="kb"):
            return asyncio.create_task(read_catalog(kind, user, token, (scope,), load))

        leader = get()
        await started.wait()
        followers = [get() for _ in range(12)]
        others = [get("b"), get(token="other"), get(scope="mine"), get(kind="skills")]
        await asyncio.sleep(0)
        leader.cancel()
        with pytest.raises(asyncio.CancelledError):
            await leader
        release.set()
        assert await asyncio.gather(*followers, *others) == [["one"]] * 16
        assert calls == 5
        assert await get() == ["one"]
        assert calls == 6
        assert not _pending

    asyncio.run(run())


@pytest.mark.parametrize("failure", [httpx.ConnectError("interrupted"), HTTPException(504)])
def test_one_retry_after_transient_error(failure):
    load = AsyncMock(side_effect=[failure, []])
    assert asyncio.run(read_catalog("skills", "user", "token", (10, "mix"), load)) == []
    assert load.await_count == 2
    assert 0 < load.await_args_list[1].args[0] < load.await_args_list[0].args[0] <= 10


@pytest.mark.parametrize("status", [401, 403, 404, 429])
def test_rejections_not_retried(status):
    response = httpx.Response(status, request=httpx.Request("GET", "https://hub.invalid/api/skills"))
    load = AsyncMock(side_effect=httpx.HTTPStatusError("denied", request=response.request, response=response))
    with pytest.raises(HTTPException) as failure:
        asyncio.run(read_catalog("skills", "user", "token", (), load))
    assert failure.value.status_code == status
    assert load.await_count == 1


def test_bounded_wait_and_cleanup():
    async def slow(_):
        await asyncio.sleep(10)

    with pytest.raises(HTTPException) as failure:
        asyncio.run(read_catalog("kb", "user", "token", ("all",), slow, budget=0.04))
    assert failure.value.status_code == 504
    assert not _pending


def test_no_false_empty_and_failure_not_cached():
    async def run():
        load = AsyncMock(side_effect=[HTTPException(503), HTTPException(503), []])
        with pytest.raises(HTTPException) as failure:
            await read_catalog("installed", "user", "token", (), load)
        assert failure.value.status_code == 503
        assert load.await_count == 2
        assert await read_catalog("installed", "user", "token", (), load) == []
        assert not _pending
    asyncio.run(run())


def test_missing_credentials_do_not_start_fetch():
    load = AsyncMock()
    with pytest.raises(HTTPException) as failure:
        asyncio.run(read_catalog("kb", "user", None, (), load))
    assert failure.value.status_code == 401
    load.assert_not_awaited()
