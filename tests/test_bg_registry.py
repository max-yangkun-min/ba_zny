"""BgTaskRegistry behaviour.

The fake provider here deliberately does **not** move tasks to a terminal state
when signalled. The previous fake did, which meant a `stop` that never actually
confirmed anything still looked like it worked, and the split-brain the redesign
exists to fix was invisible to the suite.

Anything that wants a task to finish must write `result.json`, exactly like the
real wrapper does.
"""

from __future__ import annotations

from pathlib import Path

import pytest

from blade_agent.host.execution import bg_state as bg
from blade_agent.host.execution.bg_registry import BackgroundLimitExceeded, BgTaskRegistry
from blade_agent.host.execution.bg_state import BgStatus, Probe, StopReason

pytestmark = pytest.mark.asyncio

NONCE = "b" * 32


class FakeProvider:
    """Filesystem-backed provider stub.

    Signals are recorded, not simulated: the registry must confirm termination
    from the control directory, never from the fact that it sent a signal.
    """

    def __init__(self, root: Path) -> None:
        self.root = root
        self.probe_result: dict[int, Probe] | Probe = Probe.MATCH
        self.probe_raises = False
        self.signals: list[tuple[int, str]] = []
        self.probe_calls = 0

    def _background_dir(self, bg_id: str) -> Path:
        return self.root / bg_id

    def _background_log_path(self, bg_id: str) -> Path:
        return self.root / bg_id / bg.LOG_FILE

    def _background_logical_path(self, bg_id: str) -> str:
        return f"/var/blade/bg/{bg_id}/combined.log"

    def background_host_root(self) -> Path:
        return self.root

    async def probe_background_identities(self, specs):
        self.probe_calls += 1
        if self.probe_raises:
            raise RuntimeError("docker unreachable")
        if isinstance(self.probe_result, Probe):
            return dict.fromkeys(specs, self.probe_result)
        return {pid: self.probe_result.get(pid, Probe.UNKNOWN) for pid in specs}

    async def signal_background_group(self, pgid: int, *, sig: str = "TERM") -> bool:
        self.signals.append((pgid, sig))
        return True


@pytest.fixture
def provider(tmp_path: Path) -> FakeProvider:
    return FakeProvider(tmp_path / "bg")


def seed(provider: FakeProvider, task_id: str = "bg-1", *, created_at: float = 100.0) -> Path:
    task_dir = provider._background_dir(task_id)
    task_dir.mkdir(parents=True, exist_ok=True)
    bg.atomic_write_json(
        task_dir / bg.META_FILE,
        {
            "id": task_id,
            "command": "sleep 30",
            "description": "demo",
            "cwd": ".",
            "run_nonce": NONCE,
            "created_at": created_at,
        },
    )
    (task_dir / bg.PGID_FILE).write_text("777", encoding="utf-8")
    return task_dir


def finish(task_dir: Path, **fields: object) -> None:
    """Write a wrapper-style result, the only way a task ends."""
    payload = {
        "run_nonce": NONCE,
        "exit_code": 0,
        "signal_forwarded": False,
        "ended_at": 200.0,
    }
    payload.update(fields)
    bg.atomic_write_json(task_dir / bg.RESULT_FILE, payload)


def make_registry(provider: FakeProvider, **kwargs) -> BgTaskRegistry:
    kwargs.setdefault("clock", lambda: 150.0)
    # Zero timeouts: the stop protocol is driven by observed state, so the
    # tests exercise the same branches without waiting on wall-clock deadlines.
    kwargs.setdefault("stop_term_grace_seconds", 0.0)
    kwargs.setdefault("stop_confirm_timeout_seconds", 0.0)
    kwargs.setdefault("stop_poll_interval_seconds", 0.0)
    return BgTaskRegistry(provider, **kwargs)


# --- stop tells the truth ----------------------------------------------------


async def test_stop_reports_failure_when_process_survives(provider: FakeProvider) -> None:
    """The regression that motivated the redesign.

    The old tracker forced a terminal state after a timeout and returned
    "stopped (forced)" while the provider still reported the task running.
    """
    seed(provider)
    registry = make_registry(provider)
    provider.probe_result = Probe.MATCH  # never dies

    result = await registry.stop("bg-1")

    assert result["ok"] is False
    assert result["reason"] == "still_running"
    snapshot = await registry.snapshot("bg-1")
    assert snapshot is not None
    assert snapshot.status is BgStatus.CANCELLING
    assert not snapshot.is_terminal


async def test_stop_confirms_via_result_file(provider: FakeProvider) -> None:
    task_dir = seed(provider)
    registry = make_registry(provider)

    async def die_on_signal(pgid: int, *, sig: str = "TERM") -> bool:
        provider.signals.append((pgid, sig))
        finish(task_dir, exit_code=143, signal_forwarded=True)
        return True

    provider.signal_background_group = die_on_signal

    result = await registry.stop("bg-1")
    assert result["ok"] is True
    snapshot = await registry.snapshot("bg-1")
    assert snapshot is not None
    assert snapshot.status is BgStatus.CANCELLED


async def test_stop_escalates_to_kill_then_synthesizes(provider: FakeProvider) -> None:
    """KILL takes the wrapper down too, so no result.json ever appears."""
    seed(provider)
    registry = make_registry(provider)

    async def die_on_kill(pgid: int, *, sig: str = "TERM") -> bool:
        provider.signals.append((pgid, sig))
        if sig == "KILL":
            provider.probe_result = Probe.MISMATCH
        return True

    provider.signal_background_group = die_on_kill

    result = await registry.stop("bg-1")
    assert result["ok"] is True
    assert [sig for _, sig in provider.signals] == ["TERM", "KILL"]
    snapshot = await registry.snapshot("bg-1")
    assert snapshot is not None
    # Cancelled, not lost: the stop request on disk supplies the reason.
    assert snapshot.status is BgStatus.CANCELLED


async def test_stop_refuses_to_signal_when_identity_mismatches(provider: FakeProvider) -> None:
    """Never signal a pgid that is no longer ours. PID reuse is real."""
    seed(provider)
    registry = make_registry(provider)
    provider.probe_result = Probe.MISMATCH

    result = await registry.stop("bg-1")

    assert result["ok"] is True
    assert provider.signals == []


async def test_stop_does_not_signal_when_probe_is_unknown(provider: FakeProvider) -> None:
    """A Docker hiccup must not be read as 'the process is gone'."""
    seed(provider)
    registry = make_registry(provider)
    provider.probe_raises = True

    result = await registry.stop("bg-1")

    assert result["ok"] is False
    assert result["reason"] == "probe_unknown"
    assert provider.signals == []
    snapshot = await registry.snapshot("bg-1")
    assert snapshot is not None
    assert not snapshot.is_terminal


async def test_stop_on_terminal_task_is_idempotent(provider: FakeProvider) -> None:
    task_dir = seed(provider)
    finish(task_dir, exit_code=0)
    registry = make_registry(provider)

    first = await registry.stop("bg-1")
    second = await registry.stop("bg-1")

    assert first["ok"] is True
    assert second["ok"] is True
    assert provider.signals == []


async def test_stop_unknown_task_reports_not_found(provider: FakeProvider) -> None:
    provider.root.mkdir(parents=True, exist_ok=True)
    registry = make_registry(provider)
    result = await registry.stop("bg-nope")
    assert result["ok"] is False
    assert result["reason"] == "not_found"


# --- delivery semantics ------------------------------------------------------


async def test_reading_logs_does_not_consume_the_notification(provider: FakeProvider) -> None:
    """The other regression that motivated the redesign.

    Looking at the log used to mark the task as "output read", which
    `drain_completed` then treated as "the agent already knows".
    """
    task_dir = seed(provider)
    (task_dir / bg.LOG_FILE).write_text("some output\n", encoding="utf-8")
    registry = make_registry(provider)

    assert registry.get_output("bg-1") == "some output"
    finish(task_dir, exit_code=0)
    await registry.sweep()

    pending = registry.take_agent_notifications()
    assert [item["id"] for item in pending] == ["bg-1"]


async def test_notifications_are_idempotent_once_marked(provider: FakeProvider) -> None:
    task_dir = seed(provider)
    finish(task_dir, exit_code=0)
    registry = make_registry(provider)
    await registry.sweep()

    assert len(registry.take_agent_notifications()) == 1
    registry.mark_notified("bg-1")
    assert registry.take_agent_notifications() == []


async def test_notification_id_is_stable_across_calls(provider: FakeProvider) -> None:
    task_dir = seed(provider)
    finish(task_dir, exit_code=0)
    registry = make_registry(provider)
    await registry.sweep()

    first = registry.take_agent_notifications()[0]["notification_id"]
    second = registry.take_agent_notifications()[0]["notification_id"]
    assert first == second == f"bg-1:{NONCE}"


async def test_notified_marker_survives_a_new_registry(provider: FakeProvider) -> None:
    """Marker lives on disk, so a restart does not re-notify."""
    task_dir = seed(provider)
    finish(task_dir, exit_code=0)
    first = make_registry(provider)
    await first.sweep()
    first.mark_notified("bg-1")

    second = make_registry(provider)
    await second.sweep()
    assert second.take_agent_notifications() == []


async def test_running_task_is_not_notified(provider: FakeProvider) -> None:
    seed(provider)
    registry = make_registry(provider)
    await registry.sweep()
    assert registry.take_agent_notifications() == []


async def test_unknown_identity_probes_back_off_without_marking_task_lost(
    provider: FakeProvider,
) -> None:
    seed(provider)
    provider.probe_raises = True
    now = [150.0]
    registry = make_registry(
        provider,
        clock=lambda: now[0],
        identity_probe_interval_seconds=15,
    )

    await registry.sweep()
    assert provider.probe_calls == 1
    now[0] = 165.0
    await registry.sweep()
    assert provider.probe_calls == 1
    now[0] = 180.0
    await registry.sweep()
    assert provider.probe_calls == 2
    assert not registry._entries["bg-1"].terminal


# --- terminal fixation -------------------------------------------------------


async def test_terminal_state_survives_container_loss(provider: FakeProvider) -> None:
    task_dir = seed(provider)
    finish(task_dir, exit_code=0)
    registry = make_registry(provider)
    assert (await registry.snapshot("bg-1")).status is BgStatus.SUCCEEDED

    provider.probe_result = Probe.MISMATCH
    assert (await registry.snapshot("bg-1")).status is BgStatus.SUCCEEDED


async def test_lost_is_corrected_by_a_late_real_result(provider: FakeProvider) -> None:
    """The only permitted terminal transition."""
    task_dir = seed(provider)
    registry = make_registry(provider)
    provider.probe_result = Probe.MISMATCH
    registry._synthesize("bg-1", "probe_mismatch")
    assert (await registry.snapshot("bg-1")).status is BgStatus.LOST

    finish(task_dir, exit_code=0)
    assert (await registry.snapshot("bg-1")).status is BgStatus.SUCCEEDED


async def test_completion_callback_fires_once(provider: FakeProvider) -> None:
    task_dir = seed(provider)
    seen: list[dict] = []
    registry = make_registry(provider, on_task_completed=seen.append)
    finish(task_dir, exit_code=0)

    await registry.sweep()
    await registry.sweep()

    assert len(seen) == 1
    assert seen[0]["status"] == "succeeded"


# --- classification passthrough ---------------------------------------------


async def test_status_payload_keeps_cancelled_distinct_from_failed(
    provider: FakeProvider,
) -> None:
    task_dir = seed(provider)
    bg.atomic_write_json(
        task_dir / bg.STOP_REQUEST_FILE,
        {"reason": StopReason.USER_STOP.value, "requested_at": 120.0},
    )
    finish(task_dir, exit_code=143, signal_forwarded=True)
    registry = make_registry(provider)

    status = await registry.get_status("bg-1")
    assert status is not None
    assert status["status"] == "cancelled"


# --- budgets -----------------------------------------------------------------


async def test_concurrency_limit_reports_current_tasks(provider: FakeProvider) -> None:
    for index in range(2):
        seed(provider, f"bg-{index}")
    registry = make_registry(provider, max_concurrent=2)

    with pytest.raises(BackgroundLimitExceeded) as excinfo:
        await registry.check_admission()

    assert len(excinfo.value.tasks) == 2


async def test_terminal_tasks_do_not_count_against_concurrency(provider: FakeProvider) -> None:
    finish(seed(provider, "bg-0"), exit_code=0)
    seed(provider, "bg-1")
    registry = make_registry(provider, max_concurrent=2)
    await registry.check_admission()


async def test_total_log_budget_is_enforced(provider: FakeProvider) -> None:
    task_dir = seed(provider)
    (task_dir / bg.LOG_FILE).write_bytes(b"x" * 4096)
    registry = make_registry(provider, total_log_budget_bytes=1024)

    with pytest.raises(BackgroundLimitExceeded):
        await registry.check_admission()


# --- recovery ----------------------------------------------------------------


async def test_registry_rebuilds_from_disk_without_prior_state(provider: FakeProvider) -> None:
    task_dir = seed(provider)
    finish(task_dir, exit_code=1)

    registry = make_registry(provider)
    tasks = await registry.list_tasks()

    assert [task["id"] for task in tasks] == ["bg-1"]
    assert tasks[0]["status"] == "failed"


async def test_store_skips_corrupt_directories(tmp_path: Path) -> None:
    from blade_agent.host.execution.bg_store import BgStore

    root = tmp_path / "bg"
    (root / "bg-good").mkdir(parents=True)
    bg.atomic_write_json(
        root / "bg-good" / bg.META_FILE,
        {"id": "bg-good", "run_nonce": NONCE, "created_at": 100.0},
    )
    (root / "bg-broken").mkdir(parents=True)
    (root / "bg-broken" / bg.META_FILE).write_text("{oops", encoding="utf-8")

    assert [task_id for task_id, _ in BgStore(root).iter_meta()] == ["bg-good"]


async def test_store_of_missing_root_is_empty(tmp_path: Path) -> None:
    from blade_agent.host.execution.bg_store import BgStore

    assert list(BgStore(tmp_path / "absent").iter_meta()) == []


# --- eviction ----------------------------------------------------------------


async def test_notified_terminal_tasks_are_evicted_past_the_cap(provider: FakeProvider) -> None:
    registry = make_registry(provider, retained_terminal_tasks=2)
    for index in range(4):
        task_dir = seed(provider, f"bg-{index}")
        finish(task_dir, exit_code=0, ended_at=200.0 + index)
    await registry.sweep()
    for index in range(4):
        registry.mark_notified(f"bg-{index}")

    await registry.sweep()

    assert len(registry._entries) <= 2


async def test_unnotified_terminal_tasks_are_never_evicted(provider: FakeProvider) -> None:
    """Losing a completion before the agent hears about it is unacceptable."""
    registry = make_registry(provider, retained_terminal_tasks=1)
    for index in range(3):
        finish(seed(provider, f"bg-{index}"), exit_code=0, ended_at=200.0 + index)

    await registry.sweep()
    await registry.sweep()

    assert len(registry.take_agent_notifications()) == 3


async def test_per_task_completion_callback_fires_once(provider: FakeProvider) -> None:
    """A task outliving its parent run still announces itself.

    The callback is the only immediate path to `bg:tasks_completed` and the
    agent wake-up; without it a task that finishes after the user stopped the
    foreground chat stays silent until some unrelated interaction happens.
    """
    task_dir = seed(provider)
    seen: list[dict] = []
    registry = make_registry(provider)
    registry.watch("bg-1", seen.append)

    finish(task_dir, exit_code=0)
    await registry.sweep()
    await registry.sweep()

    assert len(seen) == 1
    assert seen[0]["status"] == "succeeded"


async def test_per_task_and_registry_callbacks_both_fire(provider: FakeProvider) -> None:
    task_dir = seed(provider)
    per_task: list[dict] = []
    registry_level: list[dict] = []
    registry = make_registry(provider, on_task_completed=registry_level.append)
    registry.watch("bg-1", per_task.append)

    finish(task_dir, exit_code=0)
    await registry.sweep()

    assert len(per_task) == 1
    assert len(registry_level) == 1


async def test_wait_for_completion_is_bounded_when_nothing_finishes(
    provider: FakeProvider,
) -> None:
    """A stuck task must not hold the run open forever."""
    seed(provider)
    registry = make_registry(provider)

    assert await registry.wait_for_completion(timeout=0.01) is False


async def test_wait_for_completion_returns_immediately_with_no_tasks(
    provider: FakeProvider,
) -> None:
    provider.root.mkdir(parents=True, exist_ok=True)
    registry = make_registry(provider)

    assert await registry.wait_for_completion(timeout=30.0) is False


async def test_budgets_span_the_shared_container(tmp_path: Path) -> None:
    """Persistent containers are per user, so a per-session cap bounds nothing.

    Two sessions under the same runtime root must share one allowance, not get
    a fresh one each.
    """
    runtime_root = tmp_path / "runtime"
    own = FakeProvider(runtime_root / "session-a" / "bg_logs")
    other_root = runtime_root / "session-b" / "bg_logs"
    other_root.mkdir(parents=True)

    seed(own, "bg-a")
    sibling = FakeProvider(other_root)
    seed(sibling, "bg-b")

    registry = make_registry(own, max_concurrent=2)

    with pytest.raises(BackgroundLimitExceeded):
        await registry.check_admission()


async def test_budget_falls_back_to_own_root_for_other_layouts(tmp_path: Path) -> None:
    """Non-persistent sandboxes use a different layout; do not guess siblings."""
    provider = FakeProvider(tmp_path / ".agent" / "bg_tasks")
    seed(provider, "bg-1")
    registry = make_registry(provider, max_concurrent=2)

    await registry.check_admission()


# --- the starting window -----------------------------------------------------


async def test_stop_refuses_to_conclude_while_task_is_still_starting(
    provider: FakeProvider,
) -> None:
    """No pgid yet means nothing to signal and nothing to confirm.

    The wrapper is launched detached, so a task without a pgid may be moments
    away from running. Reporting it stopped would be the same false success the
    redesign set out to remove.
    """
    task_dir = provider._background_dir("bg-start")
    task_dir.mkdir(parents=True)
    bg.atomic_write_json(
        task_dir / bg.META_FILE,
        {"id": "bg-start", "command": "sleep 5", "run_nonce": NONCE, "created_at": 149.0},
    )
    registry = make_registry(provider, stop_starting_timeout_seconds=0.0)

    result = await registry.stop("bg-start")

    assert result["ok"] is False
    assert result["reason"] == "starting"
    assert provider.signals == []
    # The intent is still recorded, so a later stop knows this was a cancel.
    assert bg.read_stop_request(task_dir) is not None


async def test_stop_proceeds_once_the_pgid_appears(provider: FakeProvider) -> None:
    task_dir = provider._background_dir("bg-start")
    task_dir.mkdir(parents=True)
    bg.atomic_write_json(
        task_dir / bg.META_FILE,
        {"id": "bg-start", "command": "sleep 5", "run_nonce": NONCE, "created_at": 149.0},
    )
    (task_dir / bg.PGID_FILE).write_text("555", encoding="utf-8")
    provider.probe_result = Probe.MISMATCH
    registry = make_registry(provider, stop_starting_timeout_seconds=0.0)

    result = await registry.stop("bg-start")

    assert result["ok"] is True


async def test_synthesized_terminal_is_persisted_for_restart(provider: FakeProvider) -> None:
    """A verdict the host reached itself must survive a restart.

    `start_failed` and `lost` are derived, not written by the wrapper; if they
    stay in memory a restart re-derives them from wall clock and can disagree.
    """
    task_dir = provider._background_dir("bg-1")
    task_dir.mkdir(parents=True)
    bg.atomic_write_json(
        task_dir / bg.META_FILE,
        {"id": "bg-1", "command": "x", "run_nonce": NONCE, "created_at": 0.0},
    )
    registry = make_registry(provider)

    snapshot = await registry.snapshot("bg-1")
    assert snapshot is not None
    assert snapshot.status is BgStatus.FAILED

    assert (task_dir / bg.SYNTHESIZED_RESULT_FILE).exists()
    fresh = make_registry(provider)
    again = await fresh.snapshot("bg-1")
    assert again is not None
    assert again.status is BgStatus.FAILED


async def test_stale_unverified_sibling_stops_consuming_the_allowance(
    tmp_path: Path,
) -> None:
    """Nothing reclaims other sessions' directories, so age must bound them.

    Otherwise abandoned state permanently exhausts a user's concurrency and
    they can never start another background task.
    """
    runtime_root = tmp_path / "runtime"
    own = FakeProvider(runtime_root / "session-a" / "bg_logs")
    own.root.mkdir(parents=True)
    sibling = FakeProvider(runtime_root / "session-b" / "bg_logs")
    sibling.root.mkdir(parents=True)
    stale = seed(sibling, "bg-old", created_at=0.0)
    (stale / bg.PGID_FILE).write_text("999", encoding="utf-8")

    # Clock far past the staleness window: the sibling directory can no
    # longer be assumed running, so it must stop holding the allowance.
    registry = make_registry(own, max_concurrent=1, clock=lambda: 10_000_000.0)

    await registry.check_admission()


async def test_log_budget_is_enforced_while_tasks_run(provider: FakeProvider) -> None:
    """Rejecting new tasks cannot bound disk on its own.

    A command admitted while there was room — `yes >` being the obvious one —
    keeps growing afterwards, so enforcement has to act during the sweep.
    """
    task_dir = seed(provider)
    (task_dir / bg.LOG_FILE).write_bytes(b"x" * 4096)
    registry = make_registry(provider, total_log_budget_bytes=1024)

    async def die_on_signal(pgid: int, *, sig: str = "TERM") -> bool:
        provider.signals.append((pgid, sig))
        finish(task_dir, exit_code=143, signal_forwarded=True)
        return True

    provider.signal_background_group = die_on_signal

    await registry.sweep()

    assert provider.signals, "over-budget task was never signalled"
    snapshot = await registry.snapshot("bg-1")
    assert snapshot is not None
    assert snapshot.is_terminal


async def test_log_budget_leaves_tasks_alone_when_under(provider: FakeProvider) -> None:
    task_dir = seed(provider)
    (task_dir / bg.LOG_FILE).write_bytes(b"x" * 16)
    registry = make_registry(provider, total_log_budget_bytes=1024 * 1024)

    await registry.sweep()

    assert provider.signals == []


async def test_log_budget_kill_is_distinguishable_from_user_cancel(
    provider: FakeProvider,
) -> None:
    """An automatic resource kill must not read as "the user pressed stop"."""
    task_dir = seed(provider)
    bg.atomic_write_json(
        task_dir / bg.STOP_REQUEST_FILE,
        {"reason": "log_budget", "requested_at": 120.0},
    )
    finish(task_dir, exit_code=143, signal_forwarded=True)
    registry = make_registry(provider)

    status = await registry.get_status("bg-1")
    assert status is not None
    assert status["status"] == "failed"
    assert status["failure_reason"] == "log_budget_exceeded"


async def test_summaries_do_not_read_the_whole_log(provider: FakeProvider) -> None:
    """A list response must stay bounded no matter how big the log is.

    The container budget is gigabytes; loading the file to show five lines
    would let one noisy task take the server down.
    """
    task_dir = seed(provider)
    with (task_dir / bg.LOG_FILE).open("w", encoding="utf-8") as handle:
        for index in range(200_000):
            handle.write(f"line-{index}\n")
    registry = make_registry(provider)

    status = await registry.get_status("bg-1")
    assert status is not None
    assert status["output_preview"] == [f"line-{i}" for i in range(199_995, 200_000)]
    assert status["output_lines_count"] == 200_000


# --- polling survives a restart ----------------------------------------------


async def test_query_starts_polling_for_tasks_left_by_a_previous_process(
    provider: FakeProvider,
) -> None:
    """A restart loses every in-memory entry but not the running tasks.

    Without a poll loop, an absent entry means an UNKNOWN probe, and UNKNOWN is
    forbidden from deciding a terminal state — so a task whose process died
    while the server was down would report `running` forever.
    """
    seed(provider)
    registry = make_registry(provider)
    provider.probe_result = Probe.MISMATCH  # process is gone

    # A plain query is the only thing that happens when a user reopens the page.
    await registry.list_tasks()
    await registry.sweep()

    snapshot = await registry.snapshot("bg-1")
    assert snapshot is not None
    assert snapshot.status is BgStatus.LOST
    await registry.aclose()


@pytest.mark.parametrize(
    "query",
    ["list_tasks", "get_status", "running_count"],
    ids=["list", "detail", "count"],
)
async def test_poll_loop_is_created_by_every_query_not_only_by_launches(
    provider: FakeProvider, query: str
) -> None:
    """The detail endpoint reaches the registry without listing anything.

    A session recovering through that path alone would otherwise never get a
    sweep loop, and its inherited tasks would stay `running` forever.
    """
    seed(provider)
    registry = make_registry(provider)

    assert registry._poll_task is None
    if query == "get_status":
        await registry.get_status("bg-1")
    else:
        await getattr(registry, query)()
    assert registry._poll_task is not None

    await registry.aclose()


async def test_poll_loop_stops_once_everything_is_finished_and_delivered(
    provider: FakeProvider,
) -> None:
    """An idle session must not keep a timer alive forever."""
    task_dir = seed(provider)
    finish(task_dir)
    registry = make_registry(provider)

    await registry.list_tasks()
    registry.mark_notified("bg-1")
    assert registry._has_unfinished() is False

    await registry.aclose()


async def test_unfinished_while_a_terminal_result_is_still_undelivered(
    provider: FakeProvider,
) -> None:
    """Polling must outlive completion until the agent has been told."""
    task_dir = seed(provider)
    finish(task_dir)
    registry = make_registry(provider)

    await registry.list_tasks()
    assert registry._has_unfinished() is True

    await registry.aclose()


@pytest.mark.parametrize("status", ["lost", "cancelled"])
async def test_passive_terminal_notices_do_not_keep_polling(provider: FakeProvider, status: str) -> None:
    seed(provider)
    registry = make_registry(provider)
    registry.store.synthesize_terminal("bg-1", reason=status, status=status, now=200.0)
    await registry.list_tasks()
    assert registry._has_unfinished() is False
    assert registry.is_notified("bg-1") is False
    await registry.aclose()

    # Releasing the poller must not erase the notice. A new active session
    # reads the same terminal status from disk without needing the old runtime.
    restored = make_registry(provider)
    pending = restored.take_agent_notifications()
    assert len(pending) == 1
    assert pending[0]["status"] == status
    await restored.aclose()
