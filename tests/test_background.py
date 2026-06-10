"""Tests for background task manager."""

import asyncio
from pathlib import Path
import sys

import pytest

from blade_agent.host import Engine, EngineConfig
from blade_agent.host.execution import BackgroundManager


@pytest.fixture
def bg_manager():
    return BackgroundManager(max_output_lines=100)


async def _wait_for_bg_task_status(
    bg_manager: BackgroundManager,
    task_id: str,
    expected: str,
    *,
    timeout: float = 2.0,
) -> dict[str, object] | None:
    deadline = asyncio.get_running_loop().time() + timeout
    status: dict[str, object] | None = None
    while asyncio.get_running_loop().time() < deadline:
        status = bg_manager.get_status(task_id)
        if status is not None and status.get("status") == expected:
            return status
        await asyncio.sleep(0.05)
    return status


async def _wait_for_engine_task_status(
    engine: Engine,
    session_id: str,
    expected: str,
    *,
    timeout: float = 10.0,
) -> list[dict[str, object]]:
    deadline = asyncio.get_running_loop().time() + timeout
    tasks: list[dict[str, object]] = []
    while asyncio.get_running_loop().time() < deadline:
        tasks = engine.list_background_tasks(session_id)
        if tasks and tasks[0].get("status") == expected:
            return tasks
        await asyncio.sleep(0.05)
    return tasks


@pytest.mark.asyncio
@pytest.mark.process
async def test_run_simple_command(bg_manager: BackgroundManager):
    """Run a simple command and get output."""
    tid = await bg_manager.run("echo hello world")
    assert tid == "BG01"

    status = await _wait_for_bg_task_status(bg_manager, tid, "done")
    assert status is not None
    assert status["status"] == "done"
    assert status["exit_code"] == 0

    output = bg_manager.get_output(tid)
    assert output is not None
    assert "hello world" in output


@pytest.mark.asyncio
@pytest.mark.process
async def test_run_failing_command(bg_manager: BackgroundManager):
    """Failed commands are marked as failed."""
    tid = await bg_manager.run("exit 1")

    status = await _wait_for_bg_task_status(bg_manager, tid, "failed")
    assert status is not None
    assert status["status"] == "failed"
    assert status["exit_code"] == 1


@pytest.mark.asyncio
@pytest.mark.process
async def test_partial_output(bg_manager: BackgroundManager):
    """Can read output while task is still running."""
    tid = await bg_manager.run("for i in 1 2 3; do echo line-$i; sleep 0.2; done")
    await asyncio.sleep(0.3)

    # Task should still be running
    status = bg_manager.get_status(tid)
    assert status is not None

    # Should have some output already
    output = bg_manager.get_output(tid)
    assert output is not None
    assert "line-1" in output

    # Wait for completion
    await asyncio.sleep(1.0)
    output = bg_manager.get_output(tid)
    assert "line-3" in output


@pytest.mark.asyncio
@pytest.mark.process
async def test_drain_completed(bg_manager: BackgroundManager):
    """Drain returns completed tasks and clears the queue."""
    tid = await bg_manager.run("echo done")
    await _wait_for_bg_task_status(bg_manager, tid, "done")

    results = bg_manager.drain_completed()
    assert len(results) == 1
    assert results[0]["task_id"] == tid

    # Second drain should be empty
    results2 = bg_manager.drain_completed()
    assert len(results2) == 0


@pytest.mark.asyncio
@pytest.mark.process
async def test_drain_skips_read_tasks(bg_manager: BackgroundManager):
    """Drain skips tasks whose output was already read via get_output."""
    tid = await bg_manager.run("echo already-read")
    await asyncio.sleep(0.5)

    # Agent reads output via bg_output tool
    output = bg_manager.get_output(tid)
    assert "already-read" in output

    # Drain should skip this task since agent already consumed the output
    results = bg_manager.drain_completed()
    assert len(results) == 0


@pytest.mark.asyncio
@pytest.mark.process
async def test_wait_for_completion_returns_when_running_task_finishes(
    bg_manager: BackgroundManager,
):
    """Wait returns once a running task completes."""
    tid = await bg_manager.run(
        f'"{sys.executable}" -c "import time; time.sleep(0.2); print(\'done\')"'
    )

    completed = await bg_manager.wait_for_completion(timeout=1.0)

    assert completed is True
    status = bg_manager.get_status(tid)
    assert status is not None
    assert status["status"] == "done"


@pytest.mark.asyncio
@pytest.mark.process
async def test_wait_for_completion_does_not_block_on_other_running_tasks(
    bg_manager: BackgroundManager,
):
    """Wait returns when one task finishes even if another is still running."""
    short_tid = await bg_manager.run(
        f'"{sys.executable}" -c "import time; time.sleep(0.2); print(\'short\')"'
    )
    long_tid = await bg_manager.run(
        f'"{sys.executable}" -c "import time; time.sleep(10); print(\'long\')"'
    )

    completed = await bg_manager.wait_for_completion(timeout=1.0)

    assert completed is True
    short_status = bg_manager.get_status(short_tid)
    assert short_status is not None
    assert short_status["status"] == "done"
    long_status = bg_manager.get_status(long_tid)
    assert long_status is not None
    assert long_status["status"] == "running"

    await bg_manager.stop(long_tid)


@pytest.mark.asyncio
@pytest.mark.process
async def test_stop_task(bg_manager: BackgroundManager):
    """Can stop a running task."""
    tid = await bg_manager.run("sleep 10")
    await asyncio.sleep(0.2)

    assert bg_manager.has_running()
    result = await bg_manager.stop(tid)
    assert "stopped" in result

    status = bg_manager.get_status(tid)
    assert status["status"] == "done"


@pytest.mark.asyncio
@pytest.mark.process
async def test_stop_task_freezes_elapsed_time(bg_manager: BackgroundManager):
    """Stopped task elapsed time does not keep increasing."""
    tid = await bg_manager.run("sleep 10")
    await asyncio.sleep(0.2)

    await bg_manager.stop(tid)
    stopped_status = bg_manager.get_status(tid)
    await asyncio.sleep(0.3)
    later_status = bg_manager.get_status(tid)

    assert stopped_status is not None
    assert later_status is not None
    assert later_status["elapsed_seconds"] == stopped_status["elapsed_seconds"]


@pytest.mark.asyncio
@pytest.mark.process
async def test_stop_all_freezes_elapsed_time(bg_manager: BackgroundManager):
    """Session cleanup freezes elapsed time for stopped tasks."""
    tid = await bg_manager.run("sleep 10")
    await asyncio.sleep(0.2)

    bg_manager.stop_all()
    stopped_status = bg_manager.get_status(tid)
    await asyncio.sleep(0.3)
    later_status = bg_manager.get_status(tid)

    assert stopped_status is not None
    assert later_status is not None
    assert later_status["elapsed_seconds"] == stopped_status["elapsed_seconds"]


@pytest.mark.asyncio
@pytest.mark.process
async def test_list_tasks(bg_manager: BackgroundManager):
    """List all tasks."""
    await bg_manager.run("echo a")
    await bg_manager.run("echo b")
    await asyncio.sleep(0.5)

    tasks = bg_manager.list_tasks()
    assert len(tasks) == 2


@pytest.mark.asyncio
@pytest.mark.process
async def test_custom_task_id(bg_manager: BackgroundManager):
    """Can provide custom task IDs."""
    tid = await bg_manager.run("echo test", task_id="my-server")
    assert tid == "my-server"

    status = bg_manager.get_status("my-server")
    assert status is not None


@pytest.mark.asyncio
@pytest.mark.process
async def test_tail_output(bg_manager: BackgroundManager):
    """Tail parameter limits output lines."""
    tid = await bg_manager.run("for i in $(seq 1 10); do echo line-$i; done")
    await asyncio.sleep(0.5)

    output = bg_manager.get_output(tid, tail=3)
    assert output is not None
    lines = output.strip().split("\n")
    assert len(lines) == 3
    assert "line-10" in lines[-1]


@pytest.mark.asyncio
@pytest.mark.docker
async def test_delete_session_keeps_background_manager_accessible(
    tmp_path: Path,
):
    """Host engine exposes the shared background manager used by the runtime."""
    skills_path = tmp_path / "skills"
    skills_path.mkdir()
    workspace = tmp_path / "workspace"
    engine = Engine(
        skill_source_paths=[skills_path],
        workspace_path=workspace,
        config=EngineConfig(
            model="test-model", api_key="test-key", base_url="http://example.com"
        ),
        download_cache_path=skills_path,
    )

    session_id = engine.create_session("background cleanup")
    bg_manager = engine._get_bg_manager(session_id)
    assert bg_manager is not None
    task_id = await bg_manager.run("echo session-bound")
    tasks = await _wait_for_engine_task_status(engine, session_id, "succeeded")
    assert tasks

    deleted = await engine.delete_session_async(session_id)

    assert deleted is True
    status = bg_manager.get_status(task_id)
    assert status is not None
    assert engine.get_session(session_id) is None
    assert not (workspace / session_id).exists()


@pytest.mark.asyncio
async def test_engine_background_managers_are_scoped_per_session(tmp_path: Path) -> None:
    skills_path = tmp_path / "skills"
    skills_path.mkdir()
    workspace = tmp_path / "workspace"
    engine = Engine(
        skill_source_paths=[skills_path],
        workspace_path=workspace,
        config=EngineConfig(
            model="test-model", api_key="test-key", base_url="http://example.com"
        ),
        download_cache_path=skills_path,
    )

    session_a = engine.create_session("a")
    session_b = engine.create_session("b")

    assert engine._get_bg_manager(session_a) is not engine._get_bg_manager(session_b)


@pytest.mark.asyncio
@pytest.mark.docker
async def test_engine_background_tasks_use_task_ids(tmp_path: Path) -> None:
    skills_path = tmp_path / "skills"
    skills_path.mkdir()
    workspace = tmp_path / "workspace"
    engine = Engine(
        skill_source_paths=[skills_path],
        workspace_path=workspace,
        config=EngineConfig(
            model="test-model", api_key="test-key", base_url="http://example.com"
        ),
        download_cache_path=skills_path,
    )

    session_id = engine.create_session("background tasks")
    bg_manager = engine._get_bg_manager(session_id)
    assert bg_manager is not None
    task_id = await bg_manager.run("echo handled", description="执行测试任务")

    tasks = await _wait_for_engine_task_status(engine, session_id, "succeeded")

    assert len(tasks) == 1
    assert tasks[0]["id"] == task_id
    assert tasks[0]["description"] == "执行测试任务"
    assert tasks[0]["status"] == "succeeded"
    assert tasks[0]["legacy_status"] == "done"
    assert tasks[0]["exit_code"] == 0
    assert tasks[0]["recent_output"] == ["handled"]
    assert tasks[0]["output_lines_count"] == 1
    assert "log_path" not in tasks[0]


@pytest.mark.asyncio
@pytest.mark.docker
async def test_engine_background_task_debug_includes_internal_fields(tmp_path: Path) -> None:
    skills_path = tmp_path / "skills"
    skills_path.mkdir()
    workspace = tmp_path / "workspace"
    engine = Engine(
        skill_source_paths=[skills_path],
        workspace_path=workspace,
        config=EngineConfig(
            model="test-model", api_key="test-key", base_url="http://example.com"
        ),
        download_cache_path=skills_path,
    )

    session_id = engine.create_session("background debug")
    bg_manager = engine._get_bg_manager(session_id)
    assert bg_manager is not None
    task_id = await bg_manager.run("echo debug", description="调试任务")
    await _wait_for_engine_task_status(engine, session_id, "succeeded")

    task = engine.get_background_task_output(session_id, task_id, tail=5, debug=True)

    assert task is not None
    assert task["id"] == task_id
    assert task["task_id"] == task_id
    assert task["log_path"]
    assert task["lines"] == ["debug"]
