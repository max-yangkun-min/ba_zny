"""Host dispatch policy tests; execution is covered by actual Go loop tests."""
from __future__ import annotations

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from blade_agent.host.fork_resume import ForkResumeMixin
from blade_agent.host.runner_port import RunDeliveryError, RunObservationError, RunResult, RunTicket


class _Facade(ForkResumeMixin):
    def __init__(self, port):
        self.runner = port
        self._session_runtime_index = SimpleNamespace(get=lambda sid: SimpleNamespace(runtime_type="sandbox"))

    def ensure_daemon_session_path(self, sid):
        assert sid == "s"

    def _get_existing_modern_session(self, sid):
        return SimpleNamespace(id=sid, user_id="u", model=None)

    async def ensure_user_home_async(self, user_id):
        assert user_id == "u"


@pytest.fixture
def port():
    return SimpleNamespace(
        submit=AsyncMock(return_value=RunTicket("s", "fixed")),
        observe_end=AsyncMock(return_value=RunResult(status="completed", finish_reason="completed")),
        wait_end=AsyncMock(return_value=RunResult(status="completed", finish_reason="completed")),
        stop=AsyncMock(),
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("owner", [None, "board:1"])
@pytest.mark.parametrize("phase", ["submit", "observe"])
async def test_only_explicit_owner_stops_fixed_ticket_on_cancel(port, owner, phase):
    entered = asyncio.Event()

    async def block(*args, **kwargs):
        entered.set()
        await asyncio.Future()

    if phase == "submit":
        port.submit.side_effect = block
    elif owner:
        port.wait_end.side_effect = block
    else:
        port.observe_end.side_effect = block
    task = asyncio.create_task(_Facade(port)._chat("s", "work", run_id="fixed", run_owner=owner))
    await entered.wait()
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    if owner:
        port.stop.assert_awaited_once_with(RunTicket("s", "fixed"))
    else:
        port.stop.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.parametrize("owner", [None, "scheduler:1"])
async def test_uncertain_delivery_keeps_ticket_and_owner_stop_policy(port, owner):
    failure = RunDeliveryError(RunTicket("s", "fixed"), OSError("reply lost"))
    port.submit.side_effect = failure
    with pytest.raises(RunDeliveryError) as caught:
        await _Facade(port)._chat("s", "work", run_id="fixed", run_owner=owner)
    assert caught.value is failure
    if owner:
        port.stop.assert_awaited_once_with(RunTicket("s", "fixed"))
    else:
        port.stop.assert_not_called()


@pytest.mark.asyncio
async def test_observation_error_is_distinct_from_failed_submission(port):
    port.observe_end.side_effect = OSError("history temporarily unavailable")
    with pytest.raises(RunObservationError) as caught:
        await _Facade(port)._chat("s", "work")
    assert caught.value.ticket == RunTicket("s", "fixed")
    port.stop.assert_not_called()
    port.wait_end.assert_not_called()


@pytest.mark.asyncio
async def test_dispatch_preserves_declared_context_and_keeps_secrets_outside_input(port):
    facade = _Facade(port)
    await facade._chat("s", "work", registry_token="request-bearer", runtime_env={"SECRET": "value"},
                       topic_asset_refs=[], topic_asset_note=None, thinking_override=False,
                       mode_override="planning", whatif={"from_step": 2})
    request = port.submit.call_args.args[0]
    assert request.registry_bearer == "request-bearer"
    assert request.runtime_env == {"SECRET": "value"}
    assert request.input["topic_asset_refs"] == []
    assert "topic_asset_note" in request.input and request.input["topic_asset_note"] is None
    assert request.input["thinking_override"] is False
    assert request.input["mode_override"] == "planning"
    assert request.input["whatif"] == {"from_step": 2}
    assert "registry_token" not in request.input and "runtime_env" not in request.input
    assert "request-bearer" not in repr(request) and "SECRET" not in repr(request)
    await facade._chat("s", "work")
    request = port.submit.call_args.args[0]
    assert "topic_asset_refs" not in request.input and "topic_asset_note" not in request.input


# Plain child answers are selected by Go controls in the adapter, rather than a
# second Python DAG scanner; real transport coverage is in adapter_admission.


@pytest.mark.asyncio
async def test_repeated_cancellation_waits_for_owned_stop_delivery(port):
    observing, stopping, release = asyncio.Event(), asyncio.Event(), asyncio.Event()
    async def observe(*args, **kwargs):
        observing.set()
        await asyncio.Future()
    async def stop(ticket):
        assert ticket == RunTicket("s", "fixed")
        stopping.set()
        await release.wait()
    port.wait_end.side_effect = observe
    port.stop.side_effect = stop
    task = asyncio.create_task(_Facade(port)._chat("s", "work", run_id="fixed", run_owner="board:1"))
    await asyncio.wait_for(observing.wait(), 2)
    task.cancel()
    await asyncio.wait_for(stopping.wait(), 2)
    for _ in range(3):
        task.cancel()
        await asyncio.sleep(0)
    assert not task.done()
    release.set()
    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(task, 2)
    port.stop.assert_awaited_once_with(RunTicket("s", "fixed"))


@pytest.mark.asyncio
@pytest.mark.parametrize("error", [TimeoutError("deadline"), OSError("history unavailable")])
async def test_owned_observation_errors_stop_ticket_but_preserve_original_failure(port, error):
    port.wait_end.side_effect = error
    port.stop.side_effect = OSError("stop delivery uncertain")
    expected = TimeoutError if isinstance(error, TimeoutError) else RunObservationError
    with pytest.raises(expected) as caught:
        await _Facade(port)._chat("s", "work", run_id="fixed", run_owner="scheduler:1")
    if expected is TimeoutError:
        assert caught.value is error
    else:
        assert caught.value.__cause__ is error
    assert "StopRun failed: OSError" in caught.value.__notes__
    port.stop.assert_awaited_once_with(RunTicket("s", "fixed"))
