"""Compaction and runner progress run in Go without blocking Python callers."""
from __future__ import annotations

import asyncio
from pathlib import Path
import shutil

import pytest


pytestmark = pytest.mark.process


async def _go_contract(package: str, name: str) -> None:
    root = Path(__file__).resolve().parents[1]
    process = await asyncio.create_subprocess_exec(
        shutil.which("go") or "go", "test", package, "-run", f"^{name}$", "-count=1",
        cwd=root / "ba", stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
    )
    ticks = 0
    async def heartbeat():
        nonlocal ticks
        while process.returncode is None:
            ticks += 1
            await asyncio.sleep(0.005)
    ticker = asyncio.create_task(heartbeat())
    try:
        out, err = await asyncio.wait_for(process.communicate(), 90)
    finally:
        ticker.cancel()
        await asyncio.gather(ticker, return_exceptions=True)
    assert process.returncode == 0, (out + err).decode()
    assert ticks > 0


@pytest.mark.asyncio
async def test_compaction_guard_detects_compaction_after_current_turn_start():
    # Real first overflow/summary/retry and finalization must issue one summary,
    # with one frozen Context load, rather than rebuilding the old Python hook.
    await _go_contract("./internal/runner/loop", "TestS1CompactionReusesFrozenOnceContext")


@pytest.mark.asyncio
async def test_compression_scan_runs_off_loop_and_forwards_events_to_loop():
    await _go_contract("./internal/server", "TestRunnerTemporaryProgressAndPersistedAssistantFence")
