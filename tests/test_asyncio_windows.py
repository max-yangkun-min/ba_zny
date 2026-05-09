from __future__ import annotations

import asyncio
import sys

import pytest

from blade_agent.host.asyncio_windows import configure_windows_subprocess_asyncio


@pytest.mark.skipif(sys.platform != "win32", reason="Windows subprocess asyncio policy")
def test_configure_windows_sets_proactor_policy() -> None:
    configure_windows_subprocess_asyncio()
    policy = asyncio.get_event_loop_policy()
    assert isinstance(policy, asyncio.WindowsProactorEventLoopPolicy)


@pytest.mark.skipif(sys.platform == "win32", reason="non-Windows: noop smoke")
def test_configure_windows_noop_off_windows(monkeypatch) -> None:
    calls: list[object] = []

    def _spy(policy):
        calls.append(policy)

    monkeypatch.setattr(asyncio, "set_event_loop_policy", _spy)
    configure_windows_subprocess_asyncio()
    assert calls == []
