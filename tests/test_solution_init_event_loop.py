from __future__ import annotations

import asyncio
import contextvars
import threading
from pathlib import Path
from typing import Any

from blade_agent.host._engine_session_create import EngineSessionCreateMixin

_request_user: contextvars.ContextVar[str | None] = contextvars.ContextVar(
    "request_user", default=None
)


def test_worker_thread_solution_init_runs_on_server_loop(tmp_path: Path) -> None:
    # A per-user sandbox lock shared with other sessions on the server loop.
    shared_lock = asyncio.Lock()
    seen: dict[str, object] = {}
    engine = EngineSessionCreateMixin()
    source = tmp_path / "solution"
    (source / "init").mkdir(parents=True)
    (source / "init" / "run.sh").write_text("true\n")
    staged = tmp_path / "staged"

    def fake_prepare(_session_id: str, _solution: object, _role: str | None) -> dict[str, Any]:
        seen["prepare_thread"] = threading.current_thread()
        return {"solution_dir": source, "staged_solution_dir": staged}

    async def fake_run(_session_id: str, _call: dict[str, Any], *, stage_solution: bool) -> None:
        async with shared_lock:
            seen["loop"] = asyncio.get_running_loop()
            seen["user"] = _request_user.get()
            seen["stage_solution"] = stage_solution

    engine._prepare_solution_init = fake_prepare  # type: ignore[method-assign]
    engine._run_prepared_solution_init = fake_run  # type: ignore[method-assign]

    async def scenario() -> None:
        loop = asyncio.get_running_loop()
        engine.set_event_loop(loop)

        async def hold() -> None:
            async with shared_lock:
                await asyncio.sleep(0.05)

        # Contend first so the lock binds to the server loop, as in production.
        holders = asyncio.gather(hold(), hold())
        await asyncio.sleep(0)

        def create_session_in_worker() -> None:
            _request_user.set("u1")
            engine._run_solution_init("s1", object(), None)

        await asyncio.to_thread(create_session_in_worker)
        await holders
        # Later contended use on the server loop must still work.
        await asyncio.gather(hold(), hold())
        assert seen["loop"] is loop
        assert seen["user"] == "u1"
        assert seen["prepare_thread"] is not threading.main_thread()
        # Files are staged on the worker thread, not through the loop.
        assert seen["stage_solution"] is False
        assert (staged / "init" / "run.sh").is_file()

    asyncio.run(scenario())
