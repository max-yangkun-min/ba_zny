"""Durable execution coordinator for Agent Board agent tasks.

Task status is the business projection. AgentBoardTaskRun is the sole control
record for queueing, starting, stopping, recovery, and stale-worker fencing.
Task events are audit/output records only.
"""

from __future__ import annotations

import asyncio
import json
import logging
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager, suppress
from pathlib import Path
from typing import Any


from blade_agent.host._async_io import run_async_cancellation_safe
from blade_agent.host.sandbox.runner_history_guard import idle_user_histories
from blade_agent.host.runner_port import RunTicket
from blade_agent.server.runner_business import new_ticket, settle_board_run
from blade_agent.host.agent_board.git_runner import (
    GitRunner,
    LocalGitRunner,
    SandboxGitRunner,
)
from blade_agent.host.agent_board.models import (
    AgentBoardProject,
    AgentBoardRunCleanupState,
    AgentBoardTask,
    AgentBoardTaskRun,
    AgentBoardTaskRunState,
)
from blade_agent.host.agent_board.task_workspace import (
    TaskWorkspace,
    cleanup_orphan_task_worktrees,
    cleanup_task_workspace,
    enrich_task_handoff,
    prepare_task_workspace,
    reopen_task_workspace,
    task_workspace_is_registered,
)
from blade_agent.host.sessions import SessionStatus
from blade_agent.host.solutions.constants import ELITE_DESIGN_SOLUTION_ID

from ..deps import (
    get_agent_board_store,
    get_background_sessions,
    get_engine,
    get_sandbox_port_pool,
    get_session_message_queue,
)
from ..session_message_queue import PAUSE_REASON_USER_STOP
from ._agent_board_bootstrap import resolve_bootstrap_model
from ._agent_board_messages import build_headless_message
from ._agent_board_notify import notify_origin_session
from ._agent_board_projection import emit_board_task_changed
from ._board_run_lease import executor_still_running

from ._agent_board_recovery import (
    TaskRunRecoveryAction,
    TaskRunRecoveryFacts,
    plan_task_run_recovery,
)
from ._agent_board_runtime import (
    HEADLESS_TASK_OUTPUT_SCHEMA,
    sync_task_runtime_events,
)
from ._agent_board_runtime_binding import (
    ProjectRuntime,
    project_runtime,
    session_runtime,
)
from ._agent_board_workspace import is_sandbox_builtin_workspace

logger = logging.getLogger(__name__)

_dispatch_tasks: dict[int, asyncio.Task[None]] = {}


@asynccontextmanager
async def _task_git(runtime: ProjectRuntime) -> AsyncIterator[GitRunner]:
    """Run the platform's Git commands where the project repository lives.

    容器沙盒里跑是常态：服务端进程不执行用户仓库的内容，路径也和智能体看到的一致。
    无用户沙盒上下文的本地开发调用使用服务端的 GitRunner。
    """
    if (
        (runtime.host_home is None) or (not runtime.user_id)
    ):
        yield LocalGitRunner()
        return
    async with get_engine().user_sandbox_commands(runtime.user_id) as execute:
        yield SandboxGitRunner(execute, user_home=runtime.host_home)


def _record_run_event(
    run: AgentBoardTaskRun,
    *,
    kind: str,
    description: str,
    actor: str,
    err_msg: str = "",
) -> None:
    get_agent_board_store().add_task_event(
        project_id=run.project_id,
        task_id=run.task_id,
        run_id=run.id,
        session_id=run.session_id or "board",
        source_id=f"{kind}:{run.id}",
        kind=kind,
        description=description,
        err_msg=err_msg,
        actor=actor,
        payload_json=json.dumps(
            {"run_id": run.id, "generation": run.generation},
            ensure_ascii=False,
        ),
    )


def enqueue_task_run(
    task: AgentBoardTask,
    *,
    instruction: str = "",
    reuse_execution: bool = False,
) -> tuple[AgentBoardTask, AgentBoardTaskRun]:
    store = get_agent_board_store()
    run = store.create_task_run(
        task.id,
        task.project_id,
        instruction=instruction,
        reuse_execution=reuse_execution,
    )
    if run is None:
        raise RuntimeError("任务当前不能开始新的执行轮次")
    _record_run_event(
        run,
        kind="run_queued",
        description="任务已进入智能体执行队列",
        actor="platform",
    )
    updated_task = store.get_task(task.id, task.project_id)
    if updated_task is None:
        raise RuntimeError("看板任务不存在")
    schedule_task_run(run)
    return updated_task, run


def schedule_queued_task_run(
    task: AgentBoardTask,
) -> tuple[AgentBoardTask, AgentBoardTaskRun]:
    run = get_agent_board_store().get_active_task_run(task.id, task.project_id)
    if run is None or run.state != AgentBoardTaskRunState.QUEUED:
        raise RuntimeError("智能体任务缺少初始执行轮次")
    _record_run_event(
        run,
        kind="run_queued",
        description="任务已进入智能体执行队列",
        actor="platform",
    )
    schedule_task_run(run)
    return task, run


def schedule_task_run(run: AgentBoardTaskRun) -> None:
    existing = _dispatch_tasks.get(run.id)
    if existing is not None and not existing.done():
        return

    async def _dispatch() -> None:
        try:
            await _dispatch_task_run(run.id)
        except asyncio.CancelledError:
            current = get_agent_board_store().get_task_run(run.id)
            if (
                current is not None
                and current.state == AgentBoardTaskRunState.STOPPING
            ):
                await _settle_run(
                    current,
                    AgentBoardTaskRunState.STOPPED,
                    description="智能体任务已停止，可能保留部分修改",
                )
            raise
        except Exception as exc:
            logger.exception(
                "[agent-board] task run dispatch failed: run=%d task=%d",
                run.id,
                run.task_id,
            )
            current = get_agent_board_store().get_task_run(run.id)
            if current is not None:
                await _settle_run(
                    current,
                    AgentBoardTaskRunState.FAILED,
                    description="智能体任务启动失败",
                    error=str(exc),
                )
        finally:
            current_task = asyncio.current_task()
            if _dispatch_tasks.get(run.id) is current_task:
                _dispatch_tasks.pop(run.id, None)

    _dispatch_tasks[run.id] = asyncio.create_task(
        _dispatch(),
        name=f"agent-board-run-dispatch:{run.id}",
    )


async def _dispatch_task_run(run_id: int) -> None:
    store = get_agent_board_store()
    run = store.claim_task_run(run_id)
    if run is None:
        return
    task = store.get_task(run.task_id, run.project_id)
    project = store.get(run.project_id)
    if task is None or project is None:
        raise RuntimeError("看板任务或项目不存在")
    project = await align_container_with_owner(project)
    engine = get_engine()
    await engine.ensure_user_home_async(project.user_id)
    runtime = await project_runtime(project.id, project.user_id)
    _validate_sandbox_project_workspace(project.workspace_path, runtime)


    source_id = run.origin_session_id or project.owner_session_id

    def _ensure_user_ports(session_id: str, _workspace: Path) -> None:
        index = engine.session_manager.index
        source = index.get(source_id) if source_id else None
        initiator = "ui"
        if source_id and source is None:
            initiator = "unknown"
        elif source is not None and source.initiator in {"sdk", "unknown"}:
            initiator = source.initiator
        if initiator != "sdk" and source is not None and source.chat_group_id:
            groups = getattr(engine, "_chat_group_store", None)
            group = groups.get(source.chat_group_id, source.user_id) if groups is not None else None
            if group is None:
                initiator = "unknown"
            elif group.initiator == "sdk":
                initiator = "sdk"
        index.record_initiator(session_id, initiator)
        session = index.get(session_id)
        if session is not None:
            get_sandbox_port_pool().ensure_user_block(session.user_id)

    foreground = _is_elite_design_run(run)
    session_id = await asyncio.to_thread(
        engine.create_session,
        intent=task.title if foreground else f"看板任务 - {task.title}",
        user_id=project.user_id,
        solution_id=run.solution_id or None,
        biz_role_id=run.biz_role_id or None,
        model=resolve_bootstrap_model(project.user_id),
        is_headless=not foreground,
        pre_init_hook=_ensure_user_ports,
        workspace_path=project.workspace_path,
        materialize_workspace=True,
        defer_solution_init=True,
        **(
            {}
        ),
    )
    bound = store.bind_task_run_session(run.id, session_id=session_id)
    if bound is None:
        await engine.delete_session_async(session_id)
        current = store.get_task_run(run.id)
        if (
            current is not None
            and current.state == AgentBoardTaskRunState.STOPPING
        ):
            await _settle_run(
                current,
                AgentBoardTaskRunState.STOPPED,
                description="智能体任务在启动前被停止",
            )
        return
    run = bound
    store.add_session(
        project_id=project.id,
        session_id=session_id,
        session_type="agent_board_task",
        label=task.title,
        solution_id=run.solution_id,
        biz_role_id=run.biz_role_id,
        board_task_id=task.id,
        board_task_origin_session_id=run.origin_session_id,
    )
    engine.session_manager.clear_standalone_workspace_path(session_id)
    refreshed_task = store.get_task(task.id, project.id)
    if refreshed_task is not None:
        await emit_board_task_changed(project.id, refreshed_task, "updated")
    await _start_run_background(
        task=refreshed_task or task,
        run=run,
        runtime=runtime,
        initialize_solution=True,
    )


async def _load_run_workspace(
    run: AgentBoardTaskRun,
    *,
    runtime: ProjectRuntime,
    project_workspace_path: str | None = None,
) -> TaskWorkspace | None:
    persisted = run.execution_json.strip()
    if not persisted or persisted == "{}":
        return None
    try:
        workspace = TaskWorkspace.from_json(persisted)
    except (TypeError, ValueError, json.JSONDecodeError):
        return None
    if (
        project_workspace_path is not None
        and workspace.project_workspace_path
        and workspace.project_workspace_path != project_workspace_path
    ):
        logger.info(
            "[agent-board] run=%d workspace moved (%s -> %s), starting fresh",
            run.id,
            workspace.project_workspace_path,
            project_workspace_path,
        )
        return None
    _validate_sandbox_project_workspace(workspace.workspace_path, runtime)
    _validate_sandbox_project_workspace(workspace.project_workspace_path, runtime)
    if workspace.mode == "shared_workspace":
        return workspace
    if runtime.host_home is None:
        return None
    if task_workspace_is_registered(workspace, user_home=runtime.host_home):
        return workspace
    if workspace.mode == "git_worktree":
        async with _task_git(runtime) as git:
            return await reopen_task_workspace(
                workspace,
                git=git,
                user_home=runtime.host_home,
            )
    return None


async def _start_run_background(
    *,
    task: AgentBoardTask,
    run: AgentBoardTaskRun,
    runtime: ProjectRuntime,
    initialize_solution: bool,
    recovery_message: str | None = None,
) -> None:
    session_id = run.session_id
    if not session_id:
        raise RuntimeError("执行轮次尚未绑定 Session")
    engine = get_engine()
    ticket = new_ticket(session_id)
    owner = f"board:{run.id}"
    # Recorded before delivery so the cleanup fence can later tell "this run is
    # the last thing in the session" from "the session moved on since". Without
    # it the recovery path only knows the session id.
    await asyncio.to_thread(
        get_agent_board_store().record_task_run_runner_id, run.id, ticket.run_id,
    )

    async def _run() -> None:
        task_workspace: TaskWorkspace | None = None
        handoff_ready = False
        failure: Exception | None = None
        interrupted = False
        try:
            store = get_agent_board_store()
            project = store.get(run.project_id)
            if project is None:
                raise RuntimeError("看板项目不存在")
            task_workspace = await _load_run_workspace(
                run,
                runtime=runtime,
                project_workspace_path=project.workspace_path,
            )
            if task_workspace is None:
                if runtime.host_home is None:
                    raise RuntimeError("任务运行环境缺少用户目录")
                project_root = _resolve_project_root(
                    project.workspace_path,
                    runtime.host_home,
                )
                async with _task_git(runtime) as git:
                    task_workspace = await prepare_task_workspace(
                        git=git,
                        user_home=runtime.host_home,
                        project_workspace=project_root,
                        visible_project_workspace=project.workspace_path,
                        project_id=project.id,
                        task_id=task.id,
                    )
                updated_run = store.update_task_run_workspace(
                    run.id,
                    execution_json=task_workspace.to_json(),
                )
                if updated_run is None:
                    raise asyncio.CancelledError

            engine.rebind_session_workspace(session_id)
            if initialize_solution:
                await engine.run_deferred_solution_init(session_id)

            running = store.mark_task_run_running(run.id)
            if running is None:
                raise asyncio.CancelledError
            running_task = store.get_task(task.id, task.project_id)
            if running_task is None:
                raise RuntimeError("看板任务不存在")
            await emit_board_task_changed(
                task.project_id,
                running_task,
                "updated",
            )

            message = recovery_message or build_headless_message(
                project,
                running_task,
                comment=run.instruction or None,
            )
            chat_result = await engine._chat(
                session_id,
                message,
                headless=True,
                start_reason="background",
                event_handler=None,
                output_schema=HEADLESS_TASK_OUTPUT_SCHEMA,
                run_owner=owner, run_id=ticket.run_id,
            )
            structured_result = chat_result.structured_result or {}
            handoff_ready = (
                chat_result.finish_reason == "terminal_tool"
                and chat_result.status == "completed"
                and not str(structured_result.get("err_msg") or "").strip()
            )
            if not handoff_ready:
                failure = RuntimeError(
                    str(structured_result.get("err_msg") or "").strip()
                    or "智能体未提交有效结果"
                )
            else:
                async with _task_git(runtime) as git:
                    task_workspace = await enrich_task_handoff(
                        task_workspace,
                        git=git,
                        user_home=runtime.host_home,
                    )
        except asyncio.CancelledError:
            interrupted = True
            raise
        except Exception as exc:
            failure = exc
            logger.exception(
                "[agent-board] task run failed: run=%d session=%s",
                run.id,
                session_id,
            )
        finally:
            current = get_agent_board_store().get_task_run(run.id)
            if current is not None:
                if interrupted and current.state != AgentBoardTaskRunState.STOPPING:
                    await _settle_run(
                        current, AgentBoardTaskRunState.FAILED,
                        description="智能体任务已中断", error="服务停止，任务已中断", ticket=ticket,
                    )
                elif current.state == AgentBoardTaskRunState.STOPPING:
                    await _settle_run(
                        current,
                        AgentBoardTaskRunState.STOPPED,
                        description="智能体任务已停止，可能保留部分修改", ticket=ticket,
                    )
                elif handoff_ready:
                    await _settle_successful_run(
                        current,
                        workspace=task_workspace,
                        runtime=runtime,
                        engine=engine, ticket=ticket,
                    )
                else:
                    await _settle_run(
                        current,
                        AgentBoardTaskRunState.FAILED,
                        description="智能体任务执行失败",
                        error=str(failure or "智能体任务执行失败"), ticket=ticket,
                    )

    background = asyncio.create_task(
        _run(),
        name=f"agent-board-run:{run.id}:{session_id}",
    )
    get_background_sessions()[session_id] = background


def _resolve_project_root(workspace_path: str, user_home: Path) -> Path:
    if workspace_path == "/root":
        return user_home.resolve()
    if not workspace_path.startswith("/root/"):
        raise RuntimeError("项目工作目录必须位于 /root")
    parts = list(Path(workspace_path.removeprefix("/root/")).parts)
    if not parts or any(part in {"", ".."} for part in parts):
        raise RuntimeError("项目工作目录越界")
    direct = user_home / parts[0]
    alias = user_home / f"x{parts[0]}"
    root = direct if direct.exists() or not alias.exists() else alias
    resolved = root.joinpath(*parts[1:]).resolve()
    if not resolved.is_relative_to(user_home.resolve()):
        raise RuntimeError("项目工作目录越界")
    return resolved


def _validate_sandbox_project_workspace(
    workspace_path: str,
    runtime: ProjectRuntime,
) -> None:
    """Reject legacy project records that point at the read-only builtin mount."""
    if (not workspace_path) or (runtime.host_home is None):
        return
    candidate = _resolve_project_root(workspace_path, runtime.host_home)
    if is_sandbox_builtin_workspace(candidate, runtime.host_home):
        raise RuntimeError("项目工作目录不能位于内置技能目录中")


async def _settle_run(
    run: AgentBoardTaskRun, state: AgentBoardTaskRunState, *,
    description: str, error: str = "", ticket: RunTicket | None = None,
    execution_json: str | None = None,
    after_settle: Callable[[], Awaitable[None]] | None = None,
) -> bool:
    """Write the run's business result, once, then clean up.

    The conditional update in ``settle_board_run`` is the whole guarantee: it
    only matches a non-terminal row, so exactly one caller turns it terminal and
    only that caller proceeds to cleanup. Nothing is claimed and no continuation
    is stored, which is why a second process, a restart or a late duplicate
    cannot settle the same run twice.

    A crash between the update and the cleanup leaves a terminal row with
    ``cleaned_at`` still NULL; ``_cleanup_settled_task_runs`` finds it there.

    Before writing, the run must no longer have a live executor: the caller may
    be reaching here with an observation error while the runner is still writing,
    and turning the row terminal would free the task for a second generation
    against a session that is still in use. See ``_board_run_lease``.
    """
    import sqlalchemy as sa
    from blade_agent.host.db_models import AgentBoardTaskRun as RunRow

    ticket = ticket if ticket is not None and ticket.run_id else (
        await _waiter_ticket(run) or RunTicket(run.session_id or "", "")
    )
    if ticket.run_id and await executor_still_running(
        redis=_runner_redis_or_none(),
        database=get_engine().runner.db,
        session_id=ticket.session_id,
        run_id=ticket.run_id,
    ):
        # Still executing: leave the row open and come back once the runner has
        # let go of the session. Nobody else will — the caller that saw the
        # observation error drops the result and the waiter is released only by
        # a settlement — so this has to schedule its own retry.
        logger.info(
            "[agent-board] keep run open, executor still running: run=%d", run.id,
        )
        _schedule_settle_retry(
            run, state, description=description, error=error, ticket=ticket,
            execution_json=execution_json, after_settle=after_settle,
        )
        return False
    settled_runs: list[AgentBoardTaskRun] = []
    database = get_engine().runner.db

    def commit() -> None:
        with database.begin() as conn:
            settled = settle_board_run(
                conn, run.id, state=state, description=description, error=error,
            )
            if settled is None:
                return
            if execution_json is not None:
                conn.execute(sa.update(RunRow).where(RunRow.id == run.id).values(execution_json=execution_json))
            settled_runs.append(settled)

    await asyncio.to_thread(commit)
    if not settled_runs:
        # Another settler won the conditional update; its cleanup owns the side
        # effects, so this caller returns without doing any.
        return False
    await board_run_after_settle(
        run.id, ticket=ticket, after_settle=after_settle,
    )()
    return True


async def _settle_and_clean(pending: "_PendingSettlement") -> None:
    """Settle a pending run and make sure its cleanup ran too.

    ``_settle_run`` returns False both when another caller already settled the
    row and when a settlement committed but its cleanup raised. Only the second
    needs work here, and it is the one nobody else can do: the cleanup is where
    ``cleaned_at``, the event and the workspace teardown are written. So after a
    settlement, drive the cleanup again from the settled row; ``complete()`` is
    idempotent and skips whatever already finished.
    """
    settled = await _settle_run(
        pending.run, pending.state, description=pending.description,
        error=pending.error, ticket=pending.ticket,
        execution_json=pending.execution_json,
        after_settle=pending.after_settle,
    )
    if settled:
        return
    run = await asyncio.to_thread(get_agent_board_store().get_task_run, pending.run.id)
    if run is None or not run.state.is_terminal:
        # Someone else's cleanup will handle it, or it was never ours to settle.
        return
    await board_run_after_settle(
        run.id, ticket=pending.ticket, after_settle=pending.after_settle,
    )()


class _PendingSettlement:
    """A settlement that must run once the executor lets go of the session.

    The lease TTL bounds how long a *dead* runner can look alive; it says nothing
    about how long a live run may take, and agent runs routinely outlast it. So
    this is not a retry budget: the settlement stays pending for as long as the
    executor holds the lease. It is dropped only when this process exits, which
    is safe because a restart finds the run from its waiter again.
    """

    __slots__ = (
        "run", "state", "description", "error", "ticket",
        "execution_json", "after_settle",
    )

    def __init__(
        self, run: AgentBoardTaskRun, state: AgentBoardTaskRunState, *,
        description: str, error: str, ticket: RunTicket,
        execution_json: str | None,
        after_settle: Callable[[], Awaitable[None]] | None,
    ) -> None:
        self.run = run
        self.state = state
        self.description = description
        self.error = error
        self.ticket = ticket
        self.execution_json = execution_json
        self.after_settle = after_settle


# One entry per run waiting on its executor, keyed by run id so a repeated
# observation for the same run cannot queue a second settlement.
_PENDING_SETTLEMENTS: dict[int, _PendingSettlement] = {}
_SETTLEMENT_CHECK_INTERVAL = 2.0
_SETTLEMENT_DISPATCHER: asyncio.Task | None = None


def _schedule_settle_retry(
    run: AgentBoardTaskRun, state: AgentBoardTaskRunState, *, description: str,
    error: str, ticket: RunTicket, execution_json: str | None,
    after_settle: Callable[[], Awaitable[None]] | None,
) -> None:
    """Keep this run's settlement pending until its executor releases it."""
    global _SETTLEMENT_DISPATCHER

    _PENDING_SETTLEMENTS[run.id] = _PendingSettlement(
        run, state, description=description, error=error, ticket=ticket,
        execution_json=execution_json, after_settle=after_settle,
    )
    if _SETTLEMENT_DISPATCHER is not None and not _SETTLEMENT_DISPATCHER.done():
        return
    with suppress(RuntimeError):
        _SETTLEMENT_DISPATCHER = asyncio.get_running_loop().create_task(
            _dispatch_pending_settlements()
        )


async def _dispatch_pending_settlements() -> None:
    """Settle each pending run as soon as its executor stops owning the session.

    A single long-lived checker rather than one task per run: the pending set is
    bounded by concurrency, and one loop makes "which runs still wait" the only
    state to reason about.
    """
    while _PENDING_SETTLEMENTS:
        await asyncio.sleep(_SETTLEMENT_CHECK_INTERVAL)
        for run_id, pending in list(_PENDING_SETTLEMENTS.items()):

            if await executor_still_running(
                redis=_runner_redis_or_none(),
                database=get_engine().runner.db,
                session_id=pending.ticket.session_id,
                run_id=pending.ticket.run_id,
            ):
                continue
            # The check above awaited, so a newer observation for this run may
            # have replaced the entry meanwhile — a user stop replacing an
            # observation error is the common case, and its state must win.
            if _PENDING_SETTLEMENTS.get(run_id) is not pending:
                continue
            _PENDING_SETTLEMENTS.pop(run_id)
            try:
                await _settle_and_clean(pending)
            except Exception:
                # One failed attempt must not end the dispatcher: the runs behind
                # it in this loop have no other checker left, because their own
                # callers already returned. Put this one back and retry next tick,
                # unless a newer observation has already taken its place.
                logger.warning(
                    "[agent-board] settlement attempt failed, will retry: run=%d",
                    run_id, exc_info=True,
                )
                _PENDING_SETTLEMENTS.setdefault(run_id, pending)



def _runner_redis_or_none() -> Any:
    """The runner Redis connection, or None when this deployment has none.

    Optional on purpose: without the runner queue there are no leases, and a
    settlement must fall back to the recorded terminal instead of failing.
    """
    from .. import deps

    try:
        return deps.get_runner_redis()
    except Exception:
        return None


# Sessions whose teardown this process is currently running. Purely a local
# de-duplication hint; the durable guard is AgentBoardTaskRun.cleaned_at.
_CLEANUPS_IN_FLIGHT: set[str] = set()


def board_run_after_settle(
    run_id: int, *, ticket: RunTicket,
    after_settle: Callable[[], Awaitable[None]] | None = None,
) -> Callable[[], Awaitable[None]]:
    """Build one retryable cleanup callback for a live or recovered SQL winner."""
    store = get_agent_board_store()
    engine = get_engine()
    background = get_background_sessions().get(ticket.session_id)
    cleanup_done = workspace_done = False
    settled = None

    async def complete() -> None:
        nonlocal cleanup_done, workspace_done, settled
        if settled is None:
            settled = await asyncio.to_thread(store.get_task_run, run_id)
        settled_run = settled
        if settled_run is None:
            return
        if not settled_run.state.is_terminal:
            raise RuntimeError("board cleanup requires a settled task run")
        session_id = settled_run.session_id
        async def cleanup() -> None:
            nonlocal cleanup_done, workspace_done
            if not cleanup_done:
                if session_id:
                    async with asyncio.timeout(30):
                        await engine.stop_all_background_tasks(session_id)
                cleanup_done = True
            if not workspace_done:
                if after_settle is not None and settled_run.state == AgentBoardTaskRunState.SUCCEEDED:
                    await after_settle()
                workspace_done = True

        # Claim before touching anything. The state written afterwards is what
        # the recovery scan reads, so an unclaimed write would let this process
        # overwrite the decision of one that took over an expired lease.
        claim = await asyncio.to_thread(store.begin_task_run_cleanup, run_id)
        if claim is None:
            # Someone else already owns this teardown; its outcome is theirs to
            # record. Running it as well would stop the session twice and delete
            # the same workspace from two processes.
            logger.info(
                "[agent-board] cleanup already claimed elsewhere: run=%d", run_id,
            )
            return
        # Every step from here can fail, and every failure must hand the claim
        # back: the scan only runs at startup, so a row left RUNNING would sit
        # there for the life of the process no matter that its lease expired.
        try:
            if session_id:
                _CLEANUPS_IN_FLIGHT.add(session_id)
            try:
                cleaned = await _guarded_board_cleanup(settled_run, ticket, cleanup)
            finally:
                if session_id:
                    _CLEANUPS_IN_FLIGHT.discard(session_id)
            if session_id and get_background_sessions().get(session_id) is background:
                get_background_sessions().pop(session_id, None)
            if not cleaned:
                # The fence refused: this run is no longer the task's active
                # generation, so its teardown will never become eligible. Retrying
                # it would mean every future startup picks the row up and refuses
                # again. BLOCKED is the honest state — and releasing matters, or
                # the claim stays RUNNING until its lease expires and the scan
                # keeps reclaiming it.
                await asyncio.to_thread(
                    store.release_task_run_cleanup, run_id,
                    state=AgentBoardRunCleanupState.BLOCKED, claim=claim,
                )
                return
            # The teardown succeeded, but the run is not finished until its side
            # effects are out. Recording completion first would mean a failure
            # below leaves a row the recovery scan skips, losing the event and the
            # notification for good. So: side effects, then the completion marker.
            await _publish_settled_run_effects(settled_run)
            await asyncio.to_thread(store.mark_task_run_cleaned, run_id, claim=claim)
        except _SessionMovedOn as moved_on:
            # The teardown would destroy a newer turn. Not a failure to retry, so
            # the row must say so or the scan comes back to it on every startup.
            logger.info(
                "[agent-board] skip stale cleanup, session moved on: run=%d newer=%s",
                run_id, moved_on.newer_run_id,
            )
            await asyncio.to_thread(
                store.release_task_run_cleanup, run_id,
                state=AgentBoardRunCleanupState.BLOCKED, claim=claim,
            )
        except BaseException:
            logger.warning(
                "[agent-board] cleanup attempt failed: run=%d", run_id, exc_info=True,
            )
            try:
                await asyncio.to_thread(
                    store.release_task_run_cleanup, run_id,
                    state=AgentBoardRunCleanupState.PENDING, claim=claim,
                )
            except Exception:
                logger.warning(
                    "[agent-board] could not release cleanup claim: run=%d",
                    run_id, exc_info=True,
                )
            # Nothing scans the row again in this process otherwise: a
            # hand-back to pending is only visible at the next startup.
            _schedule_cleanup_retry(run_id)
            raise

    return complete


async def _guarded_board_cleanup(
    run: AgentBoardTaskRun, ticket: RunTicket,
    cleanup: Callable[[], Awaitable[None]], *, skip_managed: bool = False,
) -> bool:
    """Fence destructive cleanup against a newer generation or session writer."""
    store, engine = get_agent_board_store(), get_engine()

    def still_owned() -> bool:
        """Whether this run may still perform its teardown.

        The fence is the business row: cleanup is allowed while this run is
        still the task's active generation, its state is terminal (it already won
        the conditional update) and its teardown has not been recorded yet.

        Reading the history tail used to answer "did the execution really end".
        That question moved to the recorded terminal fact, and the waiter row
        that answered it here is gone; the row now carries the answer directly.
        """
        current = store.get_active_task_run(run.task_id, run.project_id)
        if current is None or current.id != run.id or not current.state.is_terminal:
            return False
        if current.cleaned_at is not None:
            return False
        if not run.session_id:
            return True
        return ticket.session_id == run.session_id

    async def guarded() -> bool:
        session_id = run.session_id
        if not session_id:
            if not await asyncio.to_thread(still_owned):
                return False
            await cleanup()
            return True
        async with idle_user_histories(session_id, lambda _: [
            (session_id, engine.runner.history_path(session_id)),
        ]) as idle:
            if not idle:
                raise RuntimeError("board session is busy; retry cleanup after its writer releases")
            if skip_managed and _has_local_settlement(session_id):
                return False
            if not await asyncio.to_thread(still_owned):
                return False
            # A newer turn may have started and not ended yet: then there is no
            # terminal row to compare with, and the lease is the only evidence
            # that the session is in use. Without this check the teardown would
            # stop that turn and delete the worktree it is writing.
            if await executor_still_running(
                redis=_runner_redis_or_none(),
                database=engine.runner.db,
                session_id=session_id,
                run_id=run.runner_run_id or "",
            ):
                raise _SessionMovedOn("a newer turn is still running")
            moved_on = await session_moved_on(run)
            if moved_on:
                # Do not raise: retrying would delete the newer turn's work. The
                # caller records BLOCKED so nobody comes back for it.
                raise _SessionMovedOn(moved_on)
            await cleanup()
            return True

    return await run_async_cancellation_safe(guarded())


class _SessionMovedOn(Exception):
    """The session ran something after this board run; its teardown is stale.

    Carries the newer run id so the caller can record why the cleanup was
    abandoned — that reason is the only thing that makes the row explainable
    later.
    """

    def __init__(self, newer_run_id: str) -> None:
        super().__init__(
            f"session moved on to run {newer_run_id}; cleanup would destroy it"
        )
        self.newer_run_id = newer_run_id


async def session_moved_on(run: AgentBoardTaskRun) -> str | None:
    """The newer run id if this board run is no longer the session's last turn.

    Cleanup stops the session's background work and deletes its worktree, so it
    may only run while this run is still the last thing that happened there.
    Comparing against the recorded terminal facts answers that without reading
    the history file: a terminal row with a higher ``log_seq`` in the same
    session is a later turn.

    Returns None when this run may still clean up — including when its own run id
    is unknown (rows that predate the column) and when the table is missing, as it
    is on a deployment older than #4454. Refusing to clean in those cases would
    strand every teardown for a reason that is about the observability table, not
    about safety.
    """
    own_run_id = run.runner_run_id
    if not own_run_id or not run.session_id:
        return None

    def read() -> str | None:
        import sqlalchemy as sa

        try:
            with get_engine().runner.db.connect() as conn:
                own = conn.execute(sa.text(
                    "SELECT log_seq FROM session_run_terminals "
                    "WHERE session_id=:sid AND run_id=:rid"
                ), {"sid": run.session_id, "rid": own_run_id}).first()
                if own is None:
                    # This run left no terminal fact — it was rejected before
                    # starting, or the consumer has not caught up. Nothing here
                    # can prove the session moved on.
                    return None
                newer = conn.execute(sa.text(
                    "SELECT run_id FROM session_run_terminals "
                    "WHERE session_id=:sid AND log_seq > :seq AND run_id != :rid "
                    "ORDER BY log_seq DESC LIMIT 1"
                ), {"sid": run.session_id, "seq": own.log_seq, "rid": own_run_id}).first()
                return newer.run_id if newer is not None else None
        except Exception:
            logger.warning(
                "[agent-board] cleanup fence unavailable: run=%d", run.id, exc_info=True,
            )
            return None

    return await asyncio.to_thread(read)


def _has_local_settlement(session_id: str | None) -> bool:
    """Whether this process is still working on that session's teardown.

    Only used to avoid two locally running cleanups for the same session; the
    cross-process guarantee is ``cleaned_at``, not this.
    """
    if not session_id:
        return False
    return session_id in _CLEANUPS_IN_FLIGHT


# How long one process owns a teardown before another may take it over. Longer
# than the 30s stop timeout below plus room for the workspace deletion, so a
# healthy cleanup is never stolen mid-flight; short enough that a killed process
# does not park its session for long.
_CLEANUP_LEASE_SECONDS = 180

# Delay before a failed teardown is retried inside the running process. Without
# it a hand-back to `pending` would only be noticed at the next startup, since
# the scan's only other caller is recovery.
_CLEANUP_RETRY_DELAYS = (5.0, 30.0, 120.0)
_CLEANUP_RETRY_TASKS: set[asyncio.Task] = set()


def _schedule_cleanup_retry(run_id: int, attempt: int = 0) -> None:
    """Retry a teardown that failed with a transient error, with backoff.

    Bounded on purpose: a teardown that fails persistently is a broken
    environment, and retrying it forever only burns the same timeout over and
    over. After the last delay the row stays `pending` for the next startup,
    which is where it was before this existed.
    """
    if attempt >= len(_CLEANUP_RETRY_DELAYS):
        return
    delay = _CLEANUP_RETRY_DELAYS[attempt]

    async def retry() -> None:
        await asyncio.sleep(delay)
        if _has_local_settlement(_session_for_retry(run_id)):
            # Some other path is already working on this session.
            _schedule_cleanup_retry(run_id, attempt + 1)
            return
        try:
            cleaned = await _cleanup_settled_task_runs()
        except Exception:
            logger.warning(
                "[agent-board] cleanup retry failed: run=%d", run_id, exc_info=True,
            )
            _schedule_cleanup_retry(run_id, attempt + 1)
            return
        if cleaned == 0:
            run = get_agent_board_store().get_task_run(run_id)
            if run is not None and run.cleanup_state == AgentBoardRunCleanupState.PENDING:
                _schedule_cleanup_retry(run_id, attempt + 1)

    with suppress(RuntimeError):
        task = asyncio.get_running_loop().create_task(retry())
        _CLEANUP_RETRY_TASKS.add(task)
        task.add_done_callback(_CLEANUP_RETRY_TASKS.discard)


def _session_for_retry(run_id: int) -> str | None:
    try:
        run = get_agent_board_store().get_task_run(run_id)
    except Exception:
        return None
    return run.session_id if run is not None else None


async def _cleanup_settled_task_runs() -> int:
    """Finish teardown for terminal runs whose cleanup is still owed.

    The resumable fact is ``cleanup_state``: ``pending`` is a teardown that never
    started or was handed back after a failure, and ``running`` with an expired
    lease is one whose process died. Both are due. ``blocked`` is deliberately
    not — that run must never be torn down, and retrying it would destroy a newer
    turn's work.

    Each run is claimed with a conditional update before anything destructive, so
    two workers scanning at once cannot both stop the session and delete the same
    workspace.
    """
    store = get_agent_board_store()
    cleaned = 0
    for candidate in await asyncio.to_thread(store.list_runs_awaiting_cleanup):
        if not candidate.session_id or not _task_run_owned_by_current_service(candidate):
            continue
        if _has_local_settlement(candidate.session_id):
            continue
        claimed = await asyncio.to_thread(
            store.claim_task_run_cleanup,
            candidate.id, lease_seconds=_CLEANUP_LEASE_SECONDS,
        )
        if claimed is None:
            # Another process took it between the scan and the claim.
            continue
        run, claim = claimed
        released = False

        async def hand_back(state: AgentBoardRunCleanupState) -> None:
            nonlocal released
            released = True
            await asyncio.to_thread(
                store.release_task_run_cleanup, run.id, state=state, claim=claim,
            )

        try:
            project = await asyncio.to_thread(store.get, run.project_id)
            if project is None:
                # Nothing left to tear down: the project is gone, and so is
                # whatever its runs produced. Go straight to the completion
                # marker — releasing as DONE first would clear the lease, and the
                # marker (which needs that lease and a non-done state) would then
                # match nothing, leaving cleaned_at NULL on a row no scan revisits.
                await asyncio.to_thread(
                    store.mark_task_run_cleaned, run.id, claim=claim,
                )
                continue
            workspace = TaskWorkspace.from_json(run.execution_json)
            runtime = await project_runtime(project.id, project.user_id)

            async def cleanup() -> None:
                async with asyncio.timeout(30):
                    await get_engine().stop_all_background_tasks(run.session_id)
                if (run.state == AgentBoardTaskRunState.SUCCEEDED
                        and runtime.host_home is not None and _workspace_is_scaffolding(run)):
                    await asyncio.to_thread(cleanup_task_workspace, workspace, user_home=runtime.host_home)

            try:
                done = await _guarded_board_cleanup(
                    run, RunTicket(run.session_id or "", run.runner_run_id or ""), cleanup,
                    skip_managed=True,
                )
            except _SessionMovedOn as moved_on:
                logger.info(
                    "[agent-board] abandon stale cleanup: run=%d newer=%s",
                    run.id, moved_on.newer_run_id,
                )
                await hand_back(AgentBoardRunCleanupState.BLOCKED)
                continue
            if not done:
                # The fence refused: this run is no longer the active generation,
                # so its teardown can never become eligible. Marking it pending
                # would have every later scan pick it up and refuse again.
                await hand_back(AgentBoardRunCleanupState.BLOCKED)
                continue
            # The teardown is done but the run is not finished until its side
            # effects are out. Replaying them here is the whole point of
            # recording completion last: a process that died between the two
            # leaves a row this scan picks up, and skipping the effects now would
            # lose them for good.
            await _publish_settled_run_effects(run)
            await asyncio.to_thread(store.mark_task_run_cleaned, run.id, claim=claim)
            cleaned += 1
        except Exception:
            # Hand it back as pending so a later scan can retry; a failure here
            # must not leave the row claimed until its lease expires.
            logger.warning(
                "[agent-board] defer settled run cleanup: run=%d", run.id, exc_info=True,
            )
            if released:
                continue
            try:
                await hand_back(AgentBoardRunCleanupState.PENDING)
            except Exception:
                logger.warning(
                    "[agent-board] could not release cleanup claim: run=%d",
                    run.id, exc_info=True,
                )
            # The row is pending again; arrange for something to look at it
            # without waiting for a restart.
            _schedule_cleanup_retry(run.id)
    return cleaned


async def _publish_settled_run_effects(run: AgentBoardTaskRun) -> None:
    """Emit the events a finished run owes, tolerating a vanished task.

    Called after the teardown and before the completion marker, on both the live
    and the recovered path, so the two cannot disagree about whether a settled
    run's event went out.
    """
    store = get_agent_board_store()
    task = await asyncio.to_thread(store.get_task, run.task_id, run.project_id)
    if task is None:
        return
    await asyncio.to_thread(sync_task_runtime_events, task)
    await emit_board_task_changed(task.project_id, task, "updated")
    # Starting a turn in the origin session is not idempotent: replaying it would
    # send the user a second notification and start a second run. Two markers keep
    # that from happening without also losing a notification:
    #
    #   origin_notify_started   taken before the attempt, so two workers cannot
    #                           both start a turn
    #   origin_notified         written only after the turn is accepted, which is
    #                           the fact a replay must honour
    #
    # A single "started" marker cannot serve both: a process that dies after
    # taking it but before sending would make the replay skip the notification
    # for good.
    notified = f"origin_notified:{run.id}"
    if await asyncio.to_thread(
        store.task_event_exists,
        task_id=run.task_id, session_id=run.session_id or "board", source_id=notified,
    ):
        return
    started = f"origin_notify_started:{run.id}"
    if not await asyncio.to_thread(
        store.claim_task_event,
        project_id=run.project_id,
        task_id=run.task_id,
        session_id=run.session_id or "board",
        source_id=started,
        kind="origin_notify_started",
        description="正在通知发起会话",
    ):
        # A previous attempt took this marker and never wrote `notified`: it died
        # before the turn was accepted. Clearing it makes the notification owed
        # again, so the next attempt sends it instead of skipping it forever.
        await asyncio.to_thread(
            store.drop_task_event,
            task_id=run.task_id, session_id=run.session_id or "board",
            source_id=started,
        )
        return
    try:
        await notify_origin_session(task, exclude_session_id=task.session_id)
    except BaseException:
        # The turn was not started, so the marker must not stand — otherwise the
        # retry would skip the notification entirely.
        await asyncio.to_thread(
            store.drop_task_event,
            task_id=run.task_id, session_id=run.session_id or "board",
            source_id=started,
        )
        raise
    await asyncio.to_thread(
        store.claim_task_event,
        project_id=run.project_id,
        task_id=run.task_id,
        session_id=run.session_id or "board",
        source_id=notified,
        kind="origin_notified",
        description="已通知发起会话",
    )


def _is_elite_design_run(run: AgentBoardTaskRun) -> bool:
    """专业设计任务：唯一一种"用户自己要进去干活"的看板任务。

    它和别的看板任务差在两处会静默出错的地方——会话要以前台身份建（否则不进
    左侧对话列表），工作区不能在交付后删掉（交付的原型就是工作区里的活文件，
    删了用户点进工作台只剩空态，`blade elite-design export` 也拿不到东西）。
    """
    return (run.solution_id or "").strip() == ELITE_DESIGN_SOLUTION_ID


def _workspace_is_scaffolding(run: AgentBoardTaskRun) -> bool:
    """Whether this run's worktree is scaffolding we may delete once it succeeds."""
    return not _is_elite_design_run(run)


async def _settle_successful_run(
    run: AgentBoardTaskRun,
    *,
    workspace: TaskWorkspace | None,
    runtime: ProjectRuntime,
    engine,  # noqa: ANN001
    ticket: RunTicket | None = None,
) -> bool:
    """Publish completion and clean the workspace only after durable settlement."""
    async def cleanup() -> None:
        if workspace is not None and runtime.host_home is not None and _workspace_is_scaffolding(run):
            await asyncio.to_thread(
                cleanup_task_workspace, workspace, user_home=runtime.host_home,
            )

    return await _settle_run(
        run,
        AgentBoardTaskRunState.SUCCEEDED,
        description="智能体任务执行完成", ticket=ticket,
        execution_json=workspace.to_json() if workspace is not None else None,
        after_settle=cleanup,
    )


async def _reconcile_terminal_session(
    task: AgentBoardTask,
    run: AgentBoardTaskRun,
    *,
    runtime: ProjectRuntime,
) -> bool:
    """Settle a run whose chat reached a durable terminal state before a crash."""
    if not run.session_id:
        return False
    engine = get_engine()
    session = engine.session_manager.index.get(run.session_id)
    if session is None:
        return False
    if session.status == SessionStatus.FAILED:
        description = "智能体会话已执行失败"
        await _settle_run(
            run,
            AgentBoardTaskRunState.FAILED,
            description=description,
            error=description,
        )
        return True
    if session.status != SessionStatus.COMPLETED:
        return False

    try:
        workspace = await _load_run_workspace(run, runtime=runtime)
        if workspace is None:
            raise RuntimeError("已完成的智能体会话缺少任务工作区")
        async with _task_git(runtime) as git:
            workspace = await enrich_task_handoff(
                workspace,
                git=git,
                user_home=runtime.host_home,
            )
        updated = get_agent_board_store().update_task_run_workspace(
            run.id,
            execution_json=workspace.to_json(),
        )
        if updated is None:
            return True
    except Exception as exc:
        logger.exception(
            "[agent-board] reconcile completed session failed: run=%d",
            run.id,
        )
        await _settle_run(
            run,
            AgentBoardTaskRunState.FAILED,
            description="智能体任务交接失败",
            error=str(exc),
        )
        return True

    await _settle_successful_run(
        updated,
        workspace=workspace,
        runtime=runtime,
        engine=engine,
    )
    return True


async def _waiter_ticket(run: AgentBoardTaskRun) -> RunTicket | None:
    import sqlalchemy as sa

    def read():
        with get_engine().runner.db.connect() as conn:
            row = conn.execute(sa.text(
                # 'interrupted' matters as much as 'waiting': RunnerLifecycle
                # .prepare() flips every waiting row to interrupted before
                # startup recovery runs, so a waiter-only look at 'waiting'
                # reports "no waiter" for exactly the runs recovery is here for.
                "SELECT session_id,run_id FROM session_run_waiters "
                "WHERE owner=:owner AND state IN ('waiting','interrupted')"
            ), {"owner": f"board:{run.id}"}).first()
            return RunTicket(row.session_id, row.run_id) if row is not None else None
    return await asyncio.to_thread(read)


async def _has_registered_waiter(run: AgentBoardTaskRun) -> bool:
    import sqlalchemy as sa

    def read() -> bool:
        with get_engine().runner.db.connect() as conn:
            return conn.execute(sa.text(
                "SELECT 1 FROM session_run_waiters "
                "WHERE owner=:owner AND session_id=:sid LIMIT 1"
            ), {"owner": f"board:{run.id}", "sid": run.session_id}).first() is not None

    return await asyncio.to_thread(read)


async def stop_task_run(
    task: AgentBoardTask,
    *,
    requester_session_id: str,
    fence_by_run_session: bool = False,
) -> AgentBoardTask:
    """Stop a task's active run.

    ``fence_by_run_session`` switches the fence from "the来源会话 authorizes
    this stop" to "stop whatever this run is bound to". Platform teardown needs
    the latter: it is not acting on behalf of any one origin session, and a
    task delegated by another task carries a different origin entirely.
    """
    store = get_agent_board_store()
    if fence_by_run_session:
        active = store.get_active_task_run(task.id, task.project_id)
        claim = (
            store.fence_task_run_stop(active.id) if active is not None else None
        )
    else:
        claim = store.request_task_run_stop(
            task.id,
            task.project_id,
            requester_session_id=requester_session_id,
        )
    if claim is None:
        current_run = store.get_active_task_run(task.id, task.project_id)
        if (
            current_run is None
            or current_run.state.is_terminal
        ):
            return store.get_task(task.id, task.project_id) or task
        if current_run.state != AgentBoardTaskRunState.STOPPING:
            raise RuntimeError("任务当前不能停止")
        run = current_run
    else:
        run, _previous_state = claim
        _record_run_event(
            run,
            kind="stop_requested",
            description="来源会话请求停止智能体任务",
            actor="agent",
        )

    dispatch = _dispatch_tasks.get(run.id)
    if dispatch is not None and not dispatch.done():
        dispatch.cancel()
        with suppress(asyncio.CancelledError):
            await dispatch

    if run.session_id:
        await get_session_message_queue().pause_if_active(
            run.session_id, reason=PAUSE_REASON_USER_STOP
        )
        background = get_background_sessions().get(run.session_id)
        if background is not None and not background.done():
            background.cancel()
            await asyncio.gather(background, return_exceptions=True)
    await _settle_run(
        run,
        AgentBoardTaskRunState.STOPPED,
        description=(
            "智能体任务已停止，可能保留部分修改"
            if run.session_id
            else "智能体任务在启动前被停止"
        ),
    )

    current = store.get_task(task.id, task.project_id)
    if current is None:
        raise RuntimeError("看板任务不存在")
    return current


async def align_container_with_owner(project: AgentBoardProject) -> AgentBoardProject:
    """Re-derive a container's workspace from the conversation that owns it.

    A container has no workspace of its own — it borrows the conversation's,
    and that conversation can ``cd``. Deriving it here rather than trusting
    whatever the last read wrote means it is right no matter how the caller got
    to this board: through the session endpoint, or with a remembered
    ``--project-id``. Software-factory projects own their directory and are
    returned untouched.
    """
    owner_session_id = (project.owner_session_id or "").strip()
    if not owner_session_id:
        return project
    engine = get_engine()
    if engine.session_manager.index.get(owner_session_id) is None:
        raise RuntimeError("任务所属的对话已删除")
    await session_runtime(owner_session_id, project.user_id)
    return get_agent_board_store().get_or_create_session_container(
        owner_session_id,
        user_id=project.user_id,
        name=project.name,
        workspace_path=engine.session_manager.workspace_display_path(
            owner_session_id
        ),
    )


async def stop_container_board_work(
    container_id: int,
    owner_session_id: str,
) -> tuple[int, int]:
    """Stop everything still running on a conversation's private board.

    Called when that conversation is deleted. The task rows stay — they are the
    record of what was asked for — but nothing should keep running against a
    workspace whose owner is gone, least of all when the user also asked for the
    working folder to be deleted.

    A container only ever delegates to agents, so "everything running" is
    exactly its non-terminal task runs — one concept, one teardown.

    Fencing goes through the run's own session rather than
    ``request_task_run_stop``: that one authorizes the caller against the
    task's ``origin_session_id``, which is the right check for "the来源会话
    wants to stop its task" but the wrong one here. A task delegated by another
    task carries the child task session as its origin, so an owner-authorized
    stop would deterministically refuse and leave it running.

    Returns ``(stopped, failed)`` so the caller can refuse to delete a
    workspace that something is still writing to.
    """
    store = get_agent_board_store()
    stopped = 0
    failed = 0
    for task in store.list_tasks(container_id):
        if task.assignee_type != "agent":
            continue
        run = store.get_active_task_run(task.id, container_id)
        if _has_local_settlement(run.session_id if run is not None else task.session_id):
            failed += 1
            continue
        if run is None or run.state.is_terminal:
            continue
        try:
            await stop_task_run(
                task,
                requester_session_id=task.origin_session_id or owner_session_id,
                fence_by_run_session=True,
            )
        except Exception:
            logger.exception(
                "[agent-board] failed to stop task=%d on deleted conversation %s",
                task.id,
                owner_session_id,
            )
            failed += 1
            continue
        current = store.get_task_run(run.id)
        if (current is None or not current.state.is_terminal
                or _has_local_settlement(current.session_id)):
            failed += 1
        else:
            stopped += 1
    return stopped, failed


def request_task_session_stop(session_id: str) -> bool:
    """Fence a board run before its linked chat is cancelled.

    The socket layer has already authenticated ownership of ``session_id``.
    TaskRun remains the durable authority that distinguishes an explicit stop
    from an interruption caused by server shutdown.
    """
    store = get_agent_board_store()
    task = store.get_task_by_session(session_id)
    if task is None or task.assignee_type != "agent":
        return False
    run = store.get_active_task_run(task.id, task.project_id)
    if run is None or run.session_id != session_id:
        return False
    if run.state == AgentBoardTaskRunState.STOPPING:
        return True
    claim = store.request_task_run_stop_by_session(session_id)
    if claim is None:
        current = store.get_active_task_run(task.id, task.project_id)
        if (
            current is not None
            and current.session_id == session_id
            and current.state == AgentBoardTaskRunState.STOPPING
        ):
            return True
        raise RuntimeError("智能体任务当前不能停止")
    stopped_run, _previous_state = claim
    _record_run_event(
        stopped_run,
        kind="stop_requested",
        description="任务会话请求停止智能体任务",
        actor="user",
    )
    return True


def task_run_route_session(task: AgentBoardTask) -> str | None:
    run = get_agent_board_store().get_active_task_run(task.id, task.project_id)
    return run.session_id if run is not None else None


async def _executor_owns(run: AgentBoardTaskRun) -> bool:
    """Whether a live runner still owns this run's session.

    Recovery and the settlement waiter need the same answer, so both go through
    here rather than each reading the lease their own way.
    """
    if not run.session_id:
        return False
    try:
        ticket = await _waiter_ticket(run)
    except Exception:
        logger.warning(
            "[agent-board] waiter lookup failed during recovery: run=%d",
            run.id, exc_info=True,
        )
        return True
    if ticket is None:
        # Without the run id there is nothing to compare against the lease, so
        # "no ticket" is not evidence that nobody owns the session. Defer instead
        # of settling a run that may still be executing.
        logger.info(
            "[agent-board] no waiter ticket for run=%d; deferring instead of "
            "settling it", run.id,
        )
        return True
    return await executor_still_running(
        redis=_runner_redis_or_none(),
        database=get_engine().runner.db,
        session_id=ticket.session_id,
        run_id=ticket.run_id,
    )


async def _settle_restarted_pending(run: AgentBoardTaskRun) -> None:
    """Settle a run whose executor let go while its settlement was pending.

    Nothing observed the end — the observer was in a process that exited — so the
    reported state is the one recovery already uses for that situation.
    """
    await _settle_run(
        run,
        (AgentBoardTaskRunState.STOPPED
         if run.state == AgentBoardTaskRunState.STOPPING
         else AgentBoardTaskRunState.FAILED),
        description="服务重启，智能体任务已中断", error="服务重启，智能体任务已中断",
        ticket=await _waiter_ticket(run),
    )


async def recover_task_runs() -> dict[str, int]:
    """Clean orphan worktrees, then recover only explicit nonterminal runs."""
    store = get_agent_board_store()
    cleaned = await _cleanup_settled_task_runs()
    cleaned += await _cleanup_orphan_workspaces()
    scheduled = 0
    resumed = 0
    stopped = 0
    reconciled = 0
    deferred = 0
    for run in store.list_open_task_runs():
        if not _task_run_owned_by_current_service(run):
            continue
        task = store.get_task(run.task_id, run.project_id)
        project = store.get(run.project_id)
        if task is None or project is None:
            continue
        background = (
            get_background_sessions().get(run.session_id)
            if run.session_id
            else None
        )
        has_local_background = (
            background is not None and not background.done()
        )
        if run.session_id and await _has_registered_waiter(run):
            # A registered waiter normally means the executor's own goroutine
            # owns the outcome. That owner can be gone without the row ever being
            # settled: the settlement was waiting for the executor to release its
            # lease, and this process restarted first. In that case the waiter
            # must not defer the run — it is the only evidence left that the
            # executor is gone.
            if _runner_redis_or_none() is not None and not await _executor_owns(run):
                await _settle_restarted_pending(run)
                if run.state == AgentBoardTaskRunState.STOPPING:
                    stopped += 1
                else:
                    reconciled += 1
                continue
            deferred += 1
            continue
        if (run.session_id or run.state == AgentBoardTaskRunState.STARTING) and not has_local_background:
            if await _settle_run(
                run,
                (AgentBoardTaskRunState.STOPPED if run.state == AgentBoardTaskRunState.STOPPING
                 else AgentBoardTaskRunState.FAILED),
                description="服务重启，智能体任务已中断", error="服务重启，智能体任务已中断",
            ):
                reconciled += 1
            continue
        runtime: ProjectRuntime | None = None
        runtime_available = False
        if (
            run.state != AgentBoardTaskRunState.STOPPING
            and not has_local_background
        ):
            try:
                runtime = await project_runtime(project.id, project.user_id)
                runtime_available = True
            except Exception:
                logger.warning(
                    "[agent-board] defer task run recovery: "
                    "run=%d project=%d",
                    run.id,
                    project.id,
                    exc_info=True,
                )
        session_status: SessionStatus | None = None
        if run.session_id:
            session = get_engine().session_manager.index.get(run.session_id)
            if session is not None:
                session_status = session.status
        action = plan_task_run_recovery(
            TaskRunRecoveryFacts(
                state=run.state,
                has_session=bool(run.session_id),
                has_local_background=has_local_background,
                runtime_available=runtime_available,
                session_status=session_status,
            )
        )
        if action == TaskRunRecoveryAction.SKIP:
            continue
        if action == TaskRunRecoveryAction.DEFER:
            deferred += 1
            continue
        if action == TaskRunRecoveryAction.SETTLE_STOPPED:
            if await _settle_run(
                run,
                AgentBoardTaskRunState.STOPPED,
                description="服务恢复时完成停止",
            ):
                stopped += 1
            continue
        if action == TaskRunRecoveryAction.STOP_SESSION:
            await stop_task_run(
                task,
                requester_session_id=run.origin_session_id or "",
            )
            stopped += 1
            continue
        if action == TaskRunRecoveryAction.SCHEDULE:
            schedule_task_run(run)
            scheduled += 1
            continue
        if action == TaskRunRecoveryAction.RESET_AND_SCHEDULE:
            queued = store.reset_starting_task_run(run.id)
            if queued is not None:
                schedule_task_run(queued)
                scheduled += 1
            continue
        if action == TaskRunRecoveryAction.FAIL_MISSING_SESSION:
            if await _settle_run(
                run,
                AgentBoardTaskRunState.FAILED,
                description="智能体任务 Session 不存在",
                error="智能体任务 Session 不存在",
            ):
                reconciled += 1
            continue
        assert runtime is not None
        if action == TaskRunRecoveryAction.RECONCILE_SESSION:
            if await _reconcile_terminal_session(
                task,
                run,
                runtime=runtime,
            ):
                reconciled += 1
            continue
        assert action == TaskRunRecoveryAction.RESUME
        await _start_run_background(
            task=task,
            run=run,
            runtime=runtime,
            initialize_solution=run.state == AgentBoardTaskRunState.STARTING,
            recovery_message=(
                "服务刚刚恢复。请从当前任务历史和工作目录继续未完成的工作，"
                "完成验证与 Git 提交后调用 submit_result。"
                + (
                    f"\n\n用户返工说明：\n{run.instruction}"
                    if run.instruction
                    else ""
                )
            ),
        )
        resumed += 1
    return {
        "scheduled": scheduled,
        "resumed": resumed,
        "stopped": stopped,
        "reconciled": reconciled,
        "deferred": deferred,
        "cleaned": cleaned,
    }


def _task_run_owned_by_current_service(run: AgentBoardTaskRun) -> bool:
    from blade_agent.host.worker_roles import is_multi_worker, is_daemon_worker
    return not is_multi_worker() or is_daemon_worker()


async def _cleanup_orphan_workspaces() -> int:
    store = get_agent_board_store()
    cleaned = 0
    for project in store.list_all_projects():
        try:
            runtime = await project_runtime(project.id, project.user_id)
        except Exception:
            logger.exception(
                "[agent-board] skip orphan cleanup for project=%d",
                project.id,
            )
            continue
        if (runtime.host_home is None):
            continue
        known_roots: set[str] = set()
        for task in store.list_tasks(project.id):
            raw = task.execution_json.strip()
            if not raw or raw == "{}":
                continue
            try:
                workspace = TaskWorkspace.from_json(raw)
            except (TypeError, ValueError, json.JSONDecodeError):
                continue
            if workspace.mode == "git_worktree" and workspace.worktree_root:
                known_roots.add(workspace.worktree_root)
        cleaned += await asyncio.to_thread(
            cleanup_orphan_task_worktrees,
            user_home=runtime.host_home,
            project_id=project.id,
            known_worktree_roots=known_roots,
        )
    return cleaned
