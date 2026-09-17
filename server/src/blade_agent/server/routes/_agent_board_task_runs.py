"""Durable execution coordinator for Agent Board agent tasks.

Task status is the business projection. AgentBoardTaskRun is the sole control
record for queueing, starting, stopping, recovery, and stale-worker fencing.
Task events are audit/output records only.
"""

from __future__ import annotations

import asyncio
import json
import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager, suppress
from pathlib import Path


from blade_agent.host.agent_board.git_runner import (
    GitRunner,
    LocalGitRunner,
    SandboxGitRunner,
)
from blade_agent.host.agent_board.models import (
    AgentBoardProject,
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
    validate_task_handoff,
)
from blade_agent.host.sessions import SessionStatus, is_daemon_backed
from blade_agent.host.solutions.constants import ELITE_DESIGN_SOLUTION_ID
from blade_agent.server.bridge import create_socket_bridge, status_room
from blade_agent.server.search_index_runtime import schedule_search_index_rebuild_async

from ..deps import (
    get_agent_board_store,
    get_background_sessions,
    get_engine,
    get_sandbox_port_pool,
    get_session_message_queue,
    get_session_service_route_store,
    get_socketio_server,
)
from ..session_message_queue import PAUSE_REASON_USER_STOP
from ..session_service_routes import current_service_url_from_env
from ._agent_board_bootstrap import resolve_bootstrap_model
from ._agent_board_messages import build_headless_message
from ._agent_board_notify import notify_origin_session
from ._agent_board_projection import emit_board_task_changed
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
    bind_session_runtime_record,
    project_runtime,
    session_runtime,
)
from ._agent_board_workspace import is_sandbox_builtin_workspace
from ._daemon_session_assets import materialize_daemon_session_assets

logger = logging.getLogger(__name__)

_dispatch_tasks: dict[int, asyncio.Task[None]] = {}


@asynccontextmanager
async def _task_git(runtime: ProjectRuntime) -> AsyncIterator[GitRunner]:
    """Run the platform's Git commands where the project repository lives.

    容器沙盒里跑是常态：服务端进程不执行用户仓库的内容，路径也和智能体看到的一致。
    没有沙盒可借时（daemon 运行时、本地开发）退回服务端执行，那些场景里两边看到的
    本来就是同一个文件系统。
    """
    if (
        runtime.runtime_type != "sandbox"
        or runtime.host_home is None
        or not runtime.user_id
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


# 同项目共享工作目录任务的串行锁。
# ponytail: 每个项目常驻一个 Lock 不回收；条目极小且项目数有限，够用。
_shared_workspace_locks: dict[int, asyncio.Lock] = {}


def _shared_workspace_lock(project_id: int) -> asyncio.Lock:
    lock = _shared_workspace_locks.get(project_id)
    if lock is None:
        lock = _shared_workspace_locks[project_id] = asyncio.Lock()
    return lock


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
    binding = store.get_runtime(project.id)
    if binding is None or not is_daemon_backed(binding.runtime_type):
        await engine.ensure_user_home_async(project.user_id)
    runtime = await project_runtime(project.id, project.user_id)
    _validate_sandbox_project_workspace(project.workspace_path, runtime)

    def _bind_runtime(session_id: str, _workspace: Path) -> None:
        bind_session_runtime_record(session_id, runtime)

    def _ensure_user_ports(session_id: str, _workspace: Path) -> None:
        session = engine.session_manager.index.get(session_id)
        if session is not None:
            get_sandbox_port_pool().ensure_user_block(session.user_id)

    # 专业设计任务不是"后台执行现场"：用户要在左侧对话列表里看到它、点进工作台
    # 继续跟设计智能体聊。所以它建的是一条前台会话，标题也直接用任务标题——
    # 「看板任务 - 」那个前缀是给围观后台执行用的（同 start_board_task 的人工接管）。
    foreground = _is_elite_design_run(run)
    session_id = engine.create_session(
        intent=task.title if foreground else f"看板任务 - {task.title}",
        user_id=project.user_id,
        solution_id=run.solution_id or None,
        biz_role_id=run.biz_role_id or None,
        model=resolve_bootstrap_model(project.user_id),
        is_headless=not foreground,
        pre_init_hook=_ensure_user_ports,
        pre_workspace_hook=_bind_runtime,
        workspace_path=project.workspace_path,
        materialize_workspace=not is_daemon_backed(runtime.runtime_type),
        defer_solution_init=True,
        **(
            {"sandbox_version": None}
            if is_daemon_backed(runtime.runtime_type)
            else {}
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
    # 只有"要接着在这个现场干活"的调用方才传它（派活/返工）。事后对账读的是已经
    # 发生过的那个现场，工作区搬没搬家都不影响那份交接报告。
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
        # 返工会复用上一轮的现场（`reuse_execution=True`），但那份记录里钉着当时的
        # 工作区。容器跟着对话换过目录之后再返工，复用就会改到旧目录去——丢掉这份
        # 记录，让它按现在的工作区重新开一个。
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
    sio = get_socketio_server()
    bridge = create_socket_bridge(sio, engine, session_id)

    async def _run() -> None:
        task_workspace: TaskWorkspace | None = None
        workspace_lock: asyncio.Lock | None = None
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
                if is_daemon_backed(runtime.runtime_type):
                    task_workspace = TaskWorkspace(
                        mode="shared_workspace",
                        workspace_path=project.workspace_path,
                        serial_reason="daemon_runtime",
                        project_workspace_path=project.workspace_path,
                    )
                else:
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

            if task_workspace.mode == "shared_workspace":
                # 共享项目目录的任务没有 worktree 隔离，必须同项目串行，
                # 否则多个任务会并发写同一批文件（#1413）。
                lock = _shared_workspace_lock(run.project_id)
                if lock.locked():
                    logger.info(
                        "[agent-board] run=%d waiting for shared workspace of "
                        "project=%d",
                        run.id,
                        run.project_id,
                    )
                await lock.acquire()
                workspace_lock = lock

            engine.rebind_session_workspace(session_id)
            if initialize_solution:
                if is_daemon_backed(runtime.runtime_type):
                    await materialize_daemon_session_assets(
                        engine,
                        session_id,
                        runtime,
                    )
                else:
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

            async def _validate_submit(_arguments, _context):  # noqa: ANN001
                assert task_workspace is not None
                async with _task_git(runtime) as git:
                    return await validate_task_handoff(
                        task_workspace,
                        git=git,
                        user_home=runtime.host_home,
                    )

            message = recovery_message or build_headless_message(
                project,
                running_task,
                comment=run.instruction or None,
            )
            chat_result = await engine.chat(
                session_id,
                message,
                headless=True,
                start_reason="background",
                event_handler=bridge,
                output_schema=HEADLESS_TASK_OUTPUT_SCHEMA,
                submit_result_validator=_validate_submit,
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
                store.update_task_run_workspace(
                    run.id,
                    execution_json=task_workspace.to_json(),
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
            if not bridge.chat_ended:
                await sio.emit(
                    "system:error",
                    {"message": str(exc), "session_id": session_id},
                    room=session_id,
                )
                # This path can fail before Engine emits its terminal event,
                # so the bridge cannot perform the normal invalidation.  Keep
                # the same durable-index-before-completion ordering as the
                # regular chat handler before notifying task subscribers.
                await schedule_search_index_rebuild_async(session_id)
                await sio.emit(
                    "chat:end",
                    {"session_id": session_id, "status": "failed"},
                    room=session_id,
                )
                await sio.emit(
                    "chat:end",
                    {"session_id": session_id, "status": "failed"},
                    room=status_room(session_id),
                )
        finally:
            try:
                get_background_sessions().pop(session_id, None)
                current = get_agent_board_store().get_task_run(run.id)
                if current is None:
                    return
                if (
                    interrupted
                    and current.state != AgentBoardTaskRunState.STOPPING
                ):
                    return
                if current.state == AgentBoardTaskRunState.STOPPING:
                    await _settle_run(
                        current,
                        AgentBoardTaskRunState.STOPPED,
                        description="智能体任务已停止，可能保留部分修改",
                    )
                    return
                if handoff_ready:
                    await _settle_successful_run(
                        current,
                        workspace=task_workspace,
                        runtime=runtime,
                        engine=engine,
                    )
                    return
                await _settle_run(
                    current,
                    AgentBoardTaskRunState.FAILED,
                    description="智能体任务执行失败",
                    error=str(failure or "智能体任务执行失败"),
                )
            finally:
                if workspace_lock is not None:
                    # 释放前先停掉本会话残留的后台进程：成功路径的 settle
                    # 会停，但失败/停止路径不会（停止路径在 _run 结束后才停），
                    # 不拦住的话下一个任务拿到锁时旧进程可能还在写共享目录。
                    with suppress(Exception):
                        await engine.stop_all_background_tasks(session_id)
                    workspace_lock.release()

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
    if runtime.runtime_type != "sandbox" or not workspace_path or runtime.host_home is None:
        return
    candidate = _resolve_project_root(workspace_path, runtime.host_home)
    if is_sandbox_builtin_workspace(candidate, runtime.host_home):
        raise RuntimeError("项目工作目录不能位于内置技能目录中")


async def _settle_run(
    run: AgentBoardTaskRun,
    state: AgentBoardTaskRunState,
    *,
    description: str,
    error: str = "",
) -> bool:
    store = get_agent_board_store()
    settled = store.finish_task_run(run.id, state=state, error=error)
    if settled is None:
        return False
    kind = {
        AgentBoardTaskRunState.SUCCEEDED: "run_succeeded",
        AgentBoardTaskRunState.FAILED: "run_failed",
        AgentBoardTaskRunState.STOPPED: "stopped",
    }[state]
    _record_run_event(
        settled,
        kind=kind,
        description=description,
        err_msg=error,
        actor="platform",
    )
    task = store.get_task(settled.task_id, settled.project_id)
    if task is None:
        return True
    sync_task_runtime_events(task)
    _settle_session_status(task, state)
    await emit_board_task_changed(task.project_id, task, "updated")
    asyncio.create_task(
        notify_origin_session(task, exclude_session_id=task.session_id),
        name=f"board-notify:{task.id}:{settled.id}",
    )
    return True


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
) -> bool:
    """Finish workspace teardown before publishing the task as reviewable."""
    if workspace is not None and runtime.host_home is not None:
        try:
            if run.session_id:
                await engine.stop_all_background_tasks(run.session_id)
            if _workspace_is_scaffolding(run):
                await asyncio.to_thread(
                    cleanup_task_workspace,
                    workspace,
                    user_home=runtime.host_home,
                )
        except Exception:
            logger.exception(
                "[agent-board] cleanup successful task worktree failed: run=%d",
                run.id,
            )
    return await _settle_run(
        run,
        AgentBoardTaskRunState.SUCCEEDED,
        description="智能体任务执行完成",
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


def _settle_session_status(
    task: AgentBoardTask,
    state: AgentBoardTaskRunState,
) -> None:
    if not task.session_id:
        return
    engine = get_engine()
    session = engine.session_manager.index.get(task.session_id)
    if session is None:
        return
    session_status = {
        AgentBoardTaskRunState.SUCCEEDED: SessionStatus.COMPLETED,
        AgentBoardTaskRunState.FAILED: SessionStatus.FAILED,
        AgentBoardTaskRunState.STOPPED: SessionStatus.INTERRUPTED,
    }[state]
    engine.session_manager.index.update_status(
        task.session_id,
        session_status,
    )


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
        engine = get_engine()
        # 用户/来源会话要求停止这个 run：同样暂停该会话的等待消息队列，
        # 不能让队列在任务被停掉之后接着把下一条跑起来。
        await get_session_message_queue().pause_if_active(
            run.session_id, reason=PAUSE_REASON_USER_STOP
        )
        engine.stop(run.session_id)
        background = get_background_sessions().get(run.session_id)
        if background is not None and not background.done():
            background.cancel()
            await asyncio.gather(background, return_exceptions=True)
        await engine.stop_all_background_tasks(run.session_id)
        session = engine.session_manager.index.get(run.session_id)
        if session is not None:
            engine.session_manager.index.update_status(
                run.session_id,
                SessionStatus.INTERRUPTED,
            )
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
    await emit_board_task_changed(task.project_id, current, "updated")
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
        # 对话已经没了，容器的工作目录再也没人能对齐——而且它可能刚被
        # delete_workspace 删掉。这时候排上来的 run 不能再跑，让它失败。
        raise RuntimeError("任务所属的对话已删除")
    # A lifecycle fence is a hard admission boundary. Returning the old
    # project here would let a queued task create a new session against a
    # daemon workspace that is being deleted.
    runtime = await session_runtime(owner_session_id, project.user_id)
    return get_agent_board_store().get_or_create_session_container(
        owner_session_id,
        user_id=project.user_id,
        name=project.name,
        workspace_path=engine.session_manager.workspace_display_path(
            owner_session_id
        ),
        runtime_type=runtime.runtime_type,
        daemon_id=runtime.daemon_id,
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


async def recover_task_runs(
    *,
    daemon_id: str | None = None,
) -> dict[str, int]:
    """Clean orphan worktrees, then recover only explicit nonterminal runs."""
    store = get_agent_board_store()
    cleaned = (
        0
        if daemon_id is not None
        else await _cleanup_orphan_workspaces()
    )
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
        binding = store.get_runtime(project.id)
        daemon_matches = daemon_id is None or (
            binding is not None and binding.daemon_id == daemon_id
        )
        background = (
            get_background_sessions().get(run.session_id)
            if run.session_id
            else None
        )
        has_local_background = (
            background is not None and not background.done()
        )
        runtime: ProjectRuntime | None = None
        runtime_available = False
        if (
            daemon_matches
            and run.state != AgentBoardTaskRunState.STOPPING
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
                daemon_matches=daemon_matches,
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


def _session_owned_by_current_service(session_id: str) -> bool:
    current_service_url = current_service_url_from_env()
    route_store = get_session_service_route_store()
    if current_service_url is None or route_store is None:
        return True
    target = route_store.target_for_session(session_id)
    return (
        target is None
        or target.service_url.rstrip("/") == current_service_url.rstrip("/")
    )


def _task_run_owned_by_current_service(run: AgentBoardTaskRun) -> bool:
    route_session_id = run.session_id or run.origin_session_id
    return (
        route_session_id is None
        or _session_owned_by_current_service(route_session_id)
    )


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
        if is_daemon_backed(runtime.runtime_type) or runtime.host_home is None:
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
