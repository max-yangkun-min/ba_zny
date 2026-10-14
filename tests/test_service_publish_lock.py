from __future__ import annotations

import asyncio
import multiprocessing
from pathlib import Path

from blade_agent.host.sandbox._service_publish_lock import service_publish_lock


def _publish_in_process(path: str, active, peak, guard) -> None:
    async def run() -> None:
        async with service_publish_lock(Path(path)):
            with guard:
                active.value += 1
                peak.value = max(peak.value, active.value)
            await asyncio.sleep(0.15)
            with guard:
                active.value -= 1

    asyncio.run(run())


def test_service_publish_lock_serializes_processes(tmp_path: Path) -> None:
    context = multiprocessing.get_context("spawn")
    active = context.Value("i", 0)
    peak = context.Value("i", 0)
    guard = context.Lock()
    lock_path = str(tmp_path / "shared" / "publish.lock")
    processes = [
        context.Process(target=_publish_in_process, args=(lock_path, active, peak, guard))
        for _ in range(2)
    ]
    for process in processes:
        process.start()
    for process in processes:
        process.join(timeout=5)
    assert all(not process.is_alive() and process.exitcode == 0 for process in processes)
    assert peak.value == 1
