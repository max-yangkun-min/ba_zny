"""FastAPI + Socket.IO app factory."""

from __future__ import annotations

from blade_agent.host.asyncio_windows import configure_windows_subprocess_asyncio

configure_windows_subprocess_asyncio()

import asyncio
import logging
import os
import time
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, TypedDict

from .socketio_bridge import BusinessSocket
from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from starlette.datastructures import Headers
from starlette.websockets import WebSocket
from starlette.middleware.gzip import GZipMiddleware
from starlette.middleware.sessions import SessionMiddleware
from starlette.staticfiles import NotModifiedResponse
from starlette.types import Receive, Scope, Send

from blade_agent.host.sessions import LegacySessionLayoutError
from blade_agent.host.sessions.payload_cleanup import cleanup_loop
from blade_agent.host._engine_compaction import cleanup_orphan_archive_tmp_dirs
from blade_agent.host._engine_runtime import UserHomeUnavailableError
from blade_agent.host.memory import Mem0Client
from blade_agent.host.session_asset_store import SessionAssetStore
from .env_validation import validate_retired_skill_sources
from blade_agent.host.service_endpoints import validate_service_endpoints_at_startup
from blade_agent.host.sandbox import run_sandbox_preflight
from blade_agent.host.sandbox._docker_reaper import has_persistent_user_container
from blade_agent.host.sandbox.port_lifecycle_lock import user_port_lifecycle_lock
from blade_agent.host._async_io import run_async_cancellation_safe
from blade_agent.host.tool_host._document_reader_config import (
    describe_document_reader_config,
)
from blade_agent.services.license_client import close_license_client

from .admin_dashboard import rollup as admin_trends_rollup
from .api_key_middleware import ApiKeyAuthMiddleware, run_flush_loop
from .http_access import HTTPAccessLog
from .backend_marker import BackendMarker
from .auth_bridge_admission import AuthBridgeAdmission
from .http_admission import HTTPAdmission, HTTPBudgets, overload_response
from .http_metrics import HTTPMetrics
from .app_domain_guard import AppDomainOriginGuard
from .auth_setup import close_auth, get_auth, load_auth_config, resolve_session_secret
from .deps import (
    ensure_all_users_have_pat,
    ensure_user_pat_async,
    get_background_sessions,
    get_api_key_last_used_buffer,
    get_api_key_store,
    get_daemon_store,
    get_daemon_registry,
    get_computer_transfer_store,
    get_engine,
    get_payload_log_store,
    get_publish_service,
    get_sandbox_port_pool,
    get_analytics_store,
    get_scheduler,
    get_operations_analytics_scheduler,
    get_search_index_runtime,
    get_session_message_queue,
    get_session_service_route_store,
    set_socketio_server,
    get_user_db,
    init_deps,
    revoke_stale_mock_keys,
)
from . import prod_agent_roles
from .routes import (
    admin_dashboard,
    admin_asr,
    admin_model_config,
    admin_model_probe,
    admin_env,
    admin_sandbox_limits,
    admin_nav,
    admin_web_access,
    admin_sentry,
    admin_site_visits,
    admin_ops,
    app_analytics,
    authoring_validation,
    api_keys,
    blade_os_deploy,
    chat_room_agent_api,
    chat_rooms,
    config,
    chat_groups,
    daemon,
    env,
    endpoints,
    extension_auth,
    extension_chat,
    frontend_config,
    gis,
    health,
    internal_auth,
    internal_daemon_call,
    internal_runner,
    internal_examples,
    market_publish,
    memories,
    observability,
    payload_logs,
    published_apps,
    prod_agents,
    prod_users,
    prod_workspaces,
    prod_solution,
    registry,
    computer_transfers,
    remote_computers,
    scheduled_tasks,
    self_test,
    agent_board,
    agent_board_favorites,
    agent_board_file_ops,
    agent_board_git,
    app_cli,
    app_dev_templates,
    resources,
    sdk_auth,
    session_assets,
    session_browser,
    session_port_proxy,
    sessions,
    sessions_files,
    go_schema,
    skill_data,
    solution_layouts,
    stats,
    solution_name,
    skills,
    solutions,
    swagger,
    system_info,
    user_profile,
    user_preferences,
)
from .browser import BrowserChannelManager
from .browser import routes as browser_routes
from .observability import run_event_loop_lag_monitor, start_pyroscope_from_env
from .daemon_registry import DaemonDisconnected, DaemonVersionError
from .socketio_daemon import daemon_websocket_handler
from .socketio_handlers import register_handlers
from .platform_config_fanout import (
    PlatformConfigReloadPayload,
    apply_reload as apply_platform_config_reload,
)
from .session_route_proxy import SessionRouteProxy
from .session_service_routes import current_service_url_from_env

logger = logging.getLogger(__name__)


class _CorsOptions(TypedDict):
    allow_origins: list[str]
    allow_credentials: bool
    allow_methods: list[str]
    allow_headers: list[str]
    expose_headers: list[str]


# "proxy" is here because the sandbox port proxy moved to Go: without it a
# request that reaches uvicorn directly would be answered with the app shell
# instead of a 404, which reads as "the preview works" while nothing is
# proxied. The list stays narrower than the Go router's because nginx has an
# explicit prefix location for every other dynamic path.
_SPA_EXCLUDED_PREFIXES = {"api", "frontend_config", "static", "proxy", "socket.io"}
_FRONTEND_HTML_CACHE_CONTROL = "no-store"
_FRONTEND_ASSET_CACHE_CONTROL = "public, max-age=31536000, immutable"
# 非 hash 命名的前端静态文件（fonts/、images/、tailwindcss.js 等）：短缓存 + ETag 复验
_FRONTEND_STATIC_CACHE_CONTROL = "public, max-age=3600"
# 内置静态资源（swagger 等）仅随版本升级变化：缓存一天，过期后靠 ETag 复验
_BUILTIN_STATIC_CACHE_CONTROL = "public, max-age=86400"
SESSION_MAX_AGE_SECONDS = 60 * 60 * 24 * 7
SANDBOX_ORPHAN_REAP_INTERVAL_SECONDS = 300.0
SESSION_ASSET_CLEANUP_INTERVAL_SECONDS = 3600.0
PUBLISHED_APP_RECONCILE_INTERVAL_SECONDS = float(
    os.environ.get("PUBLISHED_APP_RECONCILE_INTERVAL_SECONDS", "300")
)
APP_DEV_PORT_RECONCILE_INTERVAL_SECONDS = 60.0
PAT_ENSURE_INTERVAL_SECONDS = 3600.0


def _is_invalid_oauth_state_detail(detail: object) -> bool:
    normalized = str(detail or "").strip().lower().replace("_", " ")
    return normalized == "invalid state" or normalized.startswith("invalid state:")



async def _shutdown_active_chats(engine: Any) -> None:
    """Detach process-local observers. Interactive runs are owned by the runner."""
    tasks = {task for task in get_background_sessions().values() if not task.done()}
    for task in tasks:
        task.cancel()
    if tasks:
        await asyncio.gather(*tasks, return_exceptions=True)


def _resolve_repo_root() -> Path:
    return Path(__file__).resolve().parents[4]


def _resolve_repo_relative_path(
    configured: str | None, *, default_relative: str
) -> Path:
    # Python startup owns these paths. WORKSPACE_PATH follows Go config.Load's
    # unset/empty and repository-relative rules; Path.resolve also follows
    # symlinks, while Go's filepath.Abs/Clean keeps their spelling.
    repo_root = _resolve_repo_root()
    if configured:
        path = Path(configured).expanduser()
        if path.is_absolute():
            return path.resolve()
        return (repo_root / path).resolve()
    return (repo_root / default_relative).resolve()


def _resolve_server_log_path() -> Path:
    return _resolve_repo_relative_path(
        os.environ.get("SERVER_LOG_PATH"),
        default_relative="logs/server.log",
    )


def _logger_has_file_handler(target_logger: logging.Logger, log_path: Path) -> bool:
    resolved = log_path.resolve()
    for handler in target_logger.handlers:
        base_filename = getattr(handler, "baseFilename", None)
        if base_filename and Path(base_filename).resolve() == resolved:
            return True
    return False


def _apply_formatter_to_stream_handlers(
    target_logger: logging.Logger,
    formatter: logging.Formatter,
) -> None:
    for handler in target_logger.handlers:
        if isinstance(handler, logging.FileHandler):
            continue
        if isinstance(handler, logging.StreamHandler):
            handler.setFormatter(formatter)


def _logger_has_non_file_stream_handler(logger: logging.Logger) -> bool:
    return any(
        isinstance(h, logging.StreamHandler) and not isinstance(h, logging.FileHandler)
        for h in logger.handlers
    )


def _ensure_blade_agent_console_mirror(formatter: logging.Formatter) -> None:
    """将 ``blade_agent.*`` 日志镜像到 stderr，同时继续在 root 上写文件。

    启动后 root 往往只有 :class:`logging.FileHandler`：日志写入 ``server.log``，
    但不会出现在 stderr；运行 uvicorn 的终端主要靠自带的 StreamHandler，
    因此看不到 Blade 工具链异常，此处单独补一层控制台输出。
    """
    blade = logging.getLogger("blade_agent")
    if _logger_has_non_file_stream_handler(blade):
        return
    stream = logging.StreamHandler()
    stream.setLevel(logging.INFO)
    stream.setFormatter(formatter)
    blade.addHandler(stream)


def _configure_server_file_logging(log_path: Path | None = None) -> Path:
    resolved_log_path = (log_path or _resolve_server_log_path()).resolve()
    resolved_log_path.parent.mkdir(parents=True, exist_ok=True)

    formatter = logging.Formatter(
        "%(asctime)s [%(levelname)s] %(name)s (%(filename)s:%(lineno)d): %(message)s"
    )

    root_logger = logging.getLogger()
    # NOTSET(0) 时 ``level > INFO`` 为假，会导致 root 仍为 WARNING，blade_agent 的 INFO 进不了 FileHandler
    if root_logger.level == logging.NOTSET or root_logger.level > logging.INFO:
        root_logger.setLevel(logging.INFO)

    if not _logger_has_file_handler(root_logger, resolved_log_path):
        file_handler = logging.FileHandler(resolved_log_path, encoding="utf-8")
        file_handler.setLevel(logging.INFO)
        file_handler.setFormatter(formatter)
        root_logger.addHandler(file_handler)
    _apply_formatter_to_stream_handlers(root_logger, formatter)

    for logger_name in ("uvicorn", "uvicorn.error", "uvicorn.access"):
        target_logger = logging.getLogger(logger_name)
        if not _logger_has_file_handler(target_logger, resolved_log_path):
            file_handler = logging.FileHandler(resolved_log_path, encoding="utf-8")
            file_handler.setLevel(logging.INFO)
            file_handler.setFormatter(formatter)
            target_logger.addHandler(file_handler)
        _apply_formatter_to_stream_handlers(target_logger, formatter)

    # 宿主包显式 INFO，避免中间层 logger 级别过高拦住子记录（尤其 MCP / 工具链）
    logging.getLogger("blade_agent").setLevel(logging.INFO)
    _ensure_blade_agent_console_mirror(formatter)

    logger.info("server file logging enabled: %s", resolved_log_path)
    return resolved_log_path


async def _run_sandbox_orphan_reaper(interval_seconds: float) -> None:
    import asyncio

    while True:
        await asyncio.sleep(interval_seconds)
        try:
            await get_engine().reap_sandbox_orphans(
                release_port_block=get_sandbox_port_pool().release_user_block
            )
            await _reconcile_sandbox_ports()
        except Exception:
            logger.debug("periodic orphan reap failed (non-fatal)", exc_info=True)


async def _reconcile_sandbox_ports() -> None:
    from blade_agent.host.worker_roles import is_daemon_worker, is_multi_worker

    # Host-wide scan: one worker is enough; others would only repeat Docker calls.
    if is_multi_worker() and not is_daemon_worker():
        return
    pool = get_sandbox_port_pool()
    released = set()
    for user_id in await asyncio.to_thread(pool.stale_user_ids):
        async with user_port_lifecycle_lock(pool.lock_root, user_id):
            if not await has_persistent_user_container(user_id):
                if await run_async_cancellation_safe(
                    asyncio.to_thread(pool.release_if_stale, user_id)
                ):
                    released.add(user_id)
    if released:
        logger.info("released orphaned sandbox port blocks: users=%d", len(released))


async def _run_startup_sandbox_cleanup() -> None:
    """Run Docker sandbox cleanup after the server is ready."""
    engine = get_engine()
    try:
        removed = await engine.cleanup_legacy_sandbox_containers()
        logger.info(
            "startup background legacy sandbox cleanup finished: removed=%d", removed
        )
    except Exception:
        logger.debug(
            "legacy sandbox cleanup in background failed (non-fatal)", exc_info=True
        )
    try:
        await engine.reap_sandbox_orphans(
            release_port_block=get_sandbox_port_pool().release_user_block
        )
        await _reconcile_sandbox_ports()
        logger.info("startup background sandbox orphan reap finished")
    except Exception:
        logger.debug("orphan reap in background failed (non-fatal)", exc_info=True)


async def _run_startup_archive_tmp_cleanup() -> None:
    """Remove stale archive temp dirs after the server is ready."""
    import asyncio

    try:
        await asyncio.to_thread(
            cleanup_orphan_archive_tmp_dirs,
            get_engine().session_manager.workspace,
        )
        logger.info("startup background archive tmp cleanup finished")
    except Exception:
        logger.debug(
            "archive tmp cleanup in background failed (non-fatal)", exc_info=True
        )


#: 中转文件的清扫间隔。闲置判定本身是 30 分钟，扫得比它勤一点就够。
TRANSFER_SWEEP_INTERVAL_SECONDS = 10 * 60


async def _run_transfer_sweeper(interval_seconds: int) -> None:
    """清掉废弃的大文件中转文件。

    每次传输最大 2 GB，没人回收的话反复传几次就能把服务端磁盘吃光。启动时先清
    上一轮的遗留——那些文件的内存记录已经随重启消失，再也没人认领得了。
    """
    import asyncio

    try:
        store = get_computer_transfer_store()
    except AssertionError:
        return
    try:
        removed = await asyncio.to_thread(store.sweep_orphans_on_start)
        if removed:
            logger.info("startup transfer cleanup removed %d stale files", removed)
    except Exception:
        logger.debug("startup transfer cleanup failed (non-fatal)", exc_info=True)

    while True:
        await asyncio.sleep(interval_seconds)
        try:
            await asyncio.to_thread(store.sweep)
        except Exception:
            logger.debug("transfer sweep failed (non-fatal)", exc_info=True)


async def _run_startup_workflow_snapshot_reap() -> None:
    """启动清扫所有会话的孤儿 .run-* 运行快照(可达 200MiB/个)。

    对账触发的回收只覆盖之后还有活动的会话;运行中崩掉、此后只被保留/查看的
    会话得靠这里,不然一会话一残留累积到显式删除才释放。
    """
    try:
        engine = get_engine()
        for info in engine.session_manager.index.list_all():
            try:
                await engine.resources.reap_orphan_snapshots(info.session_id)
            except Exception:  # noqa: BLE001 — 单会话失败不拦其余
                logger.debug(
                    "workflow snapshot reap failed: %s", info.session_id, exc_info=True
                )
        logger.info("startup background workflow snapshot reap finished")
    except Exception:
        logger.debug(
            "workflow snapshot reap in background failed (non-fatal)", exc_info=True
        )


async def _run_startup_agent_board_recovery() -> None:
    try:
        from .routes._agent_board_task_runs import recover_task_runs

        result = await recover_task_runs()
        logger.info(
            "startup agent board recovery finished: "
            "scheduled=%d resumed=%d stopped=%d reconciled=%d "
            "deferred=%d cleaned=%d",
            result["scheduled"],
            result["resumed"],
            result["stopped"],
            result["reconciled"],
            result["deferred"],
            result["cleaned"],
        )
    except Exception:
        logger.warning("agent board recovery failed (non-fatal)", exc_info=True)


async def _run_startup_operations_analytics_session_cleanup() -> None:
    """Remove headless analysis sessions left by a process interruption."""
    try:
        engine = get_engine()
        manager = engine.session_manager
        stale = [
            info
            for info in manager.index.list_all()
            if info.is_headless and info.id.startswith("ops-analytics-")
        ]
        from .operations_analytics_runner import cleanup_analytics_session
        from .runner_lifecycle import get_owned_run_settlements
        import sqlalchemy as sa

        def cleanup_ready(session_id: str) -> bool:
            with engine.runner.db.connect() as conn:
                rows = conn.execute(
                    sa.text(
                        "SELECT run_id,state FROM session_run_waiters WHERE session_id=:sid"
                    ),
                    {"sid": session_id},
                ).all()
            # Settled already proves either a durable terminal or definitive
            # no-delivery. The latter correctly has no run terminal to reread.
            # The Go deletion writer still excludes any active execution.
            return all(state == "settled" for _run_id, state in rows)

        owned = get_owned_run_settlements(engine.runner)
        for info in stale:
            try:
                # The winner owns any in-process cleanup. Surviving metadata
                # discovers a crash after its SQL commit, never an active run.
                if any(ticket.session_id == info.id for ticket in owned.tasks):
                    continue
                if not await asyncio.to_thread(cleanup_ready, info.id):
                    continue
                await cleanup_analytics_session(engine, info.id)
            except Exception:  # noqa: BLE001 — one stale row must not block startup
                logger.warning(
                    "startup operations analytics session cleanup failed: %s",
                    info.id,
                    exc_info=True,
                )
        if stale:
            logger.info(
                "startup operations analytics session cleanup finished: removed=%d",
                len(stale),
            )
    except Exception:
        logger.warning(
            "startup operations analytics session cleanup failed (non-fatal)",
            exc_info=True,
        )


async def _run_analytics_cleanup(
    interval_seconds: float = SESSION_ASSET_CLEANUP_INTERVAL_SECONDS,
) -> None:
    import asyncio

    while True:
        await asyncio.sleep(interval_seconds)
        try:
            removed = await asyncio.to_thread(get_analytics_store().cleanup_expired)
            if removed:
                logger.info("cleaned up %d expired analytics events", removed)
        except Exception:
            logger.debug(
                "analytics retention cleanup failed (non-fatal)", exc_info=True
            )


async def _run_asset_cleanup(
    store: SessionAssetStore,
    interval_seconds: float = SESSION_ASSET_CLEANUP_INTERVAL_SECONDS,
) -> None:
    import asyncio

    while True:
        await asyncio.sleep(interval_seconds)
        try:
            count = await store.cleanup_expired()
            if count:
                logger.info("cleaned up %d expired session assets", count)
            await get_engine().cleanup_pending_daemon_runtimes()
        except Exception:
            logger.debug("asset cleanup failed (non-fatal)", exc_info=True)


async def _run_published_app_reconciler(interval_seconds: float) -> None:
    import asyncio

    while True:
        await asyncio.sleep(interval_seconds)
        try:
            await get_publish_service().reconcile()
        except Exception:
            logger.debug(
                "periodic published app reconcile failed (non-fatal)", exc_info=True
            )


async def _run_app_dev_port_reconciler(interval_seconds: float) -> None:
    import asyncio
    from blade_agent.host.worker_roles import is_daemon_worker, is_multi_worker

    if is_multi_worker() and not is_daemon_worker():
        return

    while True:
        try:
            from .routes.sessions import reconcile_app_dev_port_leases

            await reconcile_app_dev_port_leases()
        except Exception:
            logger.debug(
                "periodic app-dev port reconcile failed (non-fatal)", exc_info=True
            )
        await asyncio.sleep(interval_seconds)


async def _run_pat_ensure_loop(interval_seconds: float) -> None:
    import asyncio

    while True:
        await asyncio.sleep(interval_seconds)
        try:
            created = ensure_all_users_have_pat()
            if created:
                logger.info("periodic PAT ensure: created %d PAT(s)", created)
        except Exception:
            logger.debug("periodic PAT ensure failed (non-fatal)", exc_info=True)


def _resolve_frontend_dist_dir() -> Path:
    configured = os.environ.get("FRONTEND_DIST_DIR")
    if configured:
        return Path(configured).expanduser().resolve()

    repo_root = _resolve_repo_root()
    return repo_root / "web" / "apps" / "web" / "dist"


# 只借用 StaticFiles 的条件请求判断逻辑（If-None-Match / If-Modified-Since），不用于实际 serving
_conditional_request_checker = StaticFiles(check_dir=False)


def _frontend_file_response(
    path: Path, request_headers: Headers, cache_control: str
) -> Response:
    response = FileResponse(
        path,
        stat_result=path.stat(),
        headers={"Cache-Control": cache_control},
    )
    if _conditional_request_checker.is_not_modified(response.headers, request_headers):
        return NotModifiedResponse(response.headers)
    return response


class _RangeAwareGZipMiddleware(GZipMiddleware):
    """带 Range 头的请求跳过压缩：206 Partial Content 压缩后 Content-Range 与实际字节不符。"""

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "http" and Headers(scope=scope).get("range"):
            await self.app(scope, receive, send)
            return
        await super().__call__(scope, receive, send)


class _CachedStaticFiles(StaticFiles):
    async def get_response(self, path: str, scope: Scope) -> Response:
        response = await super().get_response(path, scope)
        if response.status_code in (200, 304):
            response.headers["Cache-Control"] = _BUILTIN_STATIC_CACHE_CONTROL
        return response


def _serve_frontend(
    frontend_dir: Path, requested_path: str, request_headers: Headers
) -> Response:
    index_file = frontend_dir / "index.html"
    if not frontend_dir.is_dir() or not index_file.is_file():
        raise HTTPException(status_code=404, detail="Frontend not available")

    normalized_path = requested_path.strip("/")
    if normalized_path:
        first_segment = normalized_path.split("/", 1)[0]
        if first_segment in _SPA_EXCLUDED_PREFIXES:
            raise HTTPException(status_code=404, detail="Not Found")

        candidate = (frontend_dir / normalized_path).resolve()
        try:
            relative = candidate.relative_to(frontend_dir)
        except ValueError as exc:
            raise HTTPException(status_code=404, detail="Not Found") from exc

        if candidate.is_file():
            if candidate.suffix == ".html":
                # 直接访问 /index.html 等路径时也必须走 no-cache，否则发版后用户拿到旧 app shell
                cache_control = _FRONTEND_HTML_CACHE_CONTROL
            elif "assets" in relative.parts:
                cache_control = _FRONTEND_ASSET_CACHE_CONTROL
            else:
                cache_control = _FRONTEND_STATIC_CACHE_CONTROL
            return _frontend_file_response(candidate, request_headers, cache_control)

        if candidate.is_dir():
            nested_index = candidate / "index.html"
            if nested_index.is_file():
                return _frontend_file_response(
                    nested_index, request_headers, _FRONTEND_HTML_CACHE_CONTROL
                )

        if Path(normalized_path).suffix:
            raise HTTPException(status_code=404, detail="Not Found")

    return _frontend_file_response(
        index_file, request_headers, _FRONTEND_HTML_CACHE_CONTROL
    )


def create_app(
    workspace: Path | None = None,
    memory_client: Mem0Client | None = None,
) -> FastAPI:
    """Create and configure the FastAPI + Socket.IO application."""
    app_start = time.perf_counter()
    last_stage = app_start

    def mark_startup_stage(stage: str) -> float:
        nonlocal last_stage
        now = time.perf_counter()
        elapsed_ms = (now - last_stage) * 1000.0
        last_stage = now
        logger.info("startup stage %s finished in %.1f ms", stage, elapsed_ms)
        return elapsed_ms

    _configure_server_file_logging()
    logger.info("server startup begin")
    logger.info("document reader config: %s", describe_document_reader_config())
    start_pyroscope_from_env()
    mark_startup_stage("logging_and_observability")

    if workspace is None:
        workspace = _resolve_repo_relative_path(
            os.environ.get("WORKSPACE_PATH"),
            default_relative="workspace",
        )
    validate_retired_skill_sources()
    mark_startup_stage("resolve_paths")

    # 启动期 eager 读一次 yaml，发现配置错误就早失败（而不是第一个请求打进来才炸）
    load_auth_config()
    validate_service_endpoints_at_startup()
    mark_startup_stage("load_auth_config")
    # Initialize shared deps
    init_deps(workspace, memory_client=memory_client)
    mark_startup_stage("init_deps")
    auth = get_auth()
    session_secret = resolve_session_secret(auth.config)
    mark_startup_stage("auth_setup")

    # Socket.IO server
    sio = BusinessSocket()
    set_socketio_server(sio)
    register_handlers(sio)
    from .deps import get_session_runtime_index

    _engine_for_daemon = get_engine()
    from .socketio_daemon import invalidate_native_pending_request

    _engine_for_daemon.set_daemon_deps(
        daemon_registry=get_daemon_registry(),
        daemon_store=get_daemon_store(),
        session_runtime_index=get_session_runtime_index(),
        native_pending_request_invalidator=invalidate_native_pending_request,
    )
    # 运行中安装/使用技能后，把会话 skill_root 同步到绑定的 daemon
    if _engine_for_daemon.skill_use_service is not None:
        from .routes._daemon_session_assets import sync_session_skills_to_daemon

        _engine_for_daemon.skill_use_service.set_session_skill_sync(
            lambda sid: sync_session_skills_to_daemon(_engine_for_daemon, sid)
        )

        # 账号对账仍需把工作流/Hook 投影同步到 daemon；插件选择属于 sandbox-only
        # 运行时，不能把插件资源变更发布到 daemon。
        async def _resource_changed_daemon_sync(
            sid: str, kind: str, name: str, action: str
        ) -> None:
            del name, action
            if kind == "plugins":
                return
            await sync_session_skills_to_daemon(_engine_for_daemon, sid)

        _engine_for_daemon.resources.set_on_change(_resource_changed_daemon_sync)

    mark_startup_stage("socketio_setup")

    static_dir = Path(__file__).resolve().parent / "static"

    @asynccontextmanager
    async def _lifespan(app: FastAPI) -> AsyncIterator[None]:
        await sio.start()
        lifespan_start = time.perf_counter()
        lifespan_last_stage = lifespan_start

        def mark_lifespan_stage(stage: str) -> None:
            nonlocal lifespan_last_stage
            now = time.perf_counter()
            elapsed_ms = (now - lifespan_last_stage) * 1000.0
            lifespan_last_stage = now
            logger.info(
                "startup lifespan stage %s finished in %.1f ms", stage, elapsed_ms
            )

        engine = get_engine()
        if os.environ.get("GITHUB_ACTIONS") == "true":
            logger.warning(
                "skip sandbox preflight in GitHub Actions type-generation job"
            )
        else:
            sandbox_result = await asyncio.to_thread(
                run_sandbox_preflight,
                engine._config.sandbox_image,
            )
            logger.info(
                "sandbox preflight passed: image=%s docker=%s",
                sandbox_result.image,
                sandbox_result.docker_version,
            )
        mark_lifespan_stage("sandbox_preflight")

        try:
            warmup = get_engine().warmup_tokenizer_assets()
            logger.info("tokenizer warmup finished: model_dir=%s", warmup.get("model"))
        except Exception:
            logger.warning("!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!")
            logger.warning("TOKENIZER WARMUP FAILED AT STARTUP")
            logger.warning("Service will continue to start (non-fatal).")
            logger.warning(
                "Token counting may fail until tokenizer.json is downloaded successfully."
            )
            logger.warning(
                "!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!",
                exc_info=True,
            )
        mark_lifespan_stage("tokenizer_warmup")

        try:
            # User role lists prepare builtin roles on demand.
            # Startup only prepares the shared catalog, independent of user count.
            await asyncio.to_thread(prod_agent_roles.prepare_builtin_solutions)
        except Exception:
            logger.warning(
                "builtin prod agents sync at startup failed (non-fatal)", exc_info=True
            )
        mark_lifespan_stage("builtin_prod_agents_sync")

        api_key_store = get_api_key_store()
        try:
            revoke_stale_mock_keys(api_key_store)
        except Exception:
            logger.debug("stale mock key cleanup failed (non-fatal)", exc_info=True)
        mark_lifespan_stage("stale_mock_key_cleanup")
        try:
            created = ensure_all_users_have_pat()
            if created:
                logger.info("startup PAT ensure: created %d PAT(s)", created)
        except Exception:
            logger.warning("startup PAT ensure failed (non-fatal)", exc_info=True)
        mark_lifespan_stage("pat_ensure")
        from .deps import get_runner_adapter, get_runner_redis
        from .runner_lifecycle import RunnerLifecycle

        # Redis is mandatory for the atomic switch. No Python fallback exists.
        get_runner_redis()
        runner_lifecycle = RunnerLifecycle(get_runner_adapter())
        await runner_lifecycle.prepare()
        mark_lifespan_stage("runner_recovery")
        # 队列恢复：保留等待消息与暂停状态，不自动续跑。重启前无法确认是否已被
        # 智能体接收的补充条目退回等待，由用户决定是否继续。
        try:
            restored = await get_session_message_queue().recover_after_restart(
                service_url=current_service_url_from_env(),
            )
            if restored:
                logger.info(
                    "startup session queue recovery finished: sessions=%d", restored
                )
        except Exception:
            logger.warning(
                "startup session queue recovery failed (non-fatal)", exc_info=True
            )
        mark_lifespan_stage("session_queue_recovery")
        # 运营中心趋势预聚合：启动时回填一次（有时间上限），随后交给后台循环。
        # 多 worker 下只有 daemon worker 汇总，其余 worker 各算一遍没有意义。
        trends_rollup_task: asyncio.Task[None] | None = None
        if admin_trends_rollup.should_run_here():
            trends_sessionmaker = engine.session_manager.index._sessionmaker
            try:
                # 墙钟上界：协作式的时间预算挡不住被锁或慢查询拖住的取数，而启动被拖住
                # 会让入口脚本判定就绪失败、重启容器。超时就交给第一轮对账。
                trends_reconciled = await asyncio.wait_for(
                    asyncio.to_thread(
                        admin_trends_rollup.reconcile_window,
                        trends_sessionmaker,
                        time_budget_s=admin_trends_rollup.STARTUP_BUDGET_SECONDS,
                    ),
                    timeout=admin_trends_rollup.STARTUP_DEADLINE_SECONDS,
                )
            except TimeoutError:
                logger.warning(
                    "运营中心趋势预聚合启动回填超过 %.0f 秒，剩余部分交由后台循环补齐",
                    admin_trends_rollup.STARTUP_DEADLINE_SECONDS,
                )
                trends_reconciled = False
            mark_lifespan_stage("admin_trends_rollup_backfill")
            trends_rollup_task = asyncio.create_task(
                admin_trends_rollup.run_rollup_loop(
                    trends_sessionmaker, freshly_reconciled=trends_reconciled
                ),
                name="admin-trends-rollup",
            )
        # Recovery jobs may execute sandbox commands immediately. Establish the
        # process-wide registry snapshot before any background task can run.
        await engine._network_monitor.start()
        api_key_buffer = get_api_key_last_used_buffer()
        flush_task = asyncio.create_task(
            run_flush_loop(api_key_store, api_key_buffer, interval_seconds=5.0)
        )
        sandbox_reap_task = asyncio.create_task(
            _run_sandbox_orphan_reaper(SANDBOX_ORPHAN_REAP_INTERVAL_SECONDS)
        )
        asset_cleanup_task = asyncio.create_task(
            _run_asset_cleanup(engine.session_asset_store)
        )
        analytics_cleanup_task = asyncio.create_task(_run_analytics_cleanup())
        published_app_reconcile_task = asyncio.create_task(
            _run_published_app_reconciler(PUBLISHED_APP_RECONCILE_INTERVAL_SECONDS)
        )
        app_dev_port_reconcile_task = asyncio.create_task(
            _run_app_dev_port_reconciler(APP_DEV_PORT_RECONCILE_INTERVAL_SECONDS)
        )
        startup_sandbox_cleanup_task = asyncio.create_task(
            _run_startup_sandbox_cleanup()
        )
        startup_archive_tmp_cleanup_task = asyncio.create_task(
            _run_startup_archive_tmp_cleanup()
        )
        startup_workflow_snapshot_reap_task = asyncio.create_task(
            _run_startup_workflow_snapshot_reap()
        )
        transfer_sweeper_task = asyncio.create_task(
            _run_transfer_sweeper(TRANSFER_SWEEP_INTERVAL_SECONDS)
        )
        startup_agent_board_recovery_task = asyncio.create_task(
            _run_startup_agent_board_recovery()
        )
        startup_operations_analytics_session_cleanup_task = asyncio.create_task(
            _run_startup_operations_analytics_session_cleanup()
        )
        scheduler = get_scheduler()
        scheduler_task = asyncio.create_task(scheduler.run())
        operations_analytics_scheduler = get_operations_analytics_scheduler()
        operations_analytics_task = asyncio.create_task(
            operations_analytics_scheduler.run(), name="operations-analytics-scheduler"
        )
        payload_cleanup_task = asyncio.create_task(
            cleanup_loop(
                get_payload_log_store(),
                get_engine()._session_manager.index,
            )
        )
        pat_ensure_task = asyncio.create_task(
            _run_pat_ensure_loop(PAT_ENSURE_INTERVAL_SECONDS)
        )
        search_index_runtime = get_search_index_runtime()
        await search_index_runtime.start()
        startup_search_reconciliation_task = asyncio.create_task(
            search_index_runtime.reconcile_startup(),
            name="search-index-startup-reconciliation",
        )
        event_loop_lag_task = asyncio.create_task(run_event_loop_lag_monitor())
        mark_lifespan_stage("background_tasks_start")
        logger.info(
            "[server startup ready] factory_ms=%.1f lifespan_ms=%.1f total_ms=%.1f",
            (lifespan_start - app_start) * 1000.0,
            (time.perf_counter() - lifespan_start) * 1000.0,
            (time.perf_counter() - app_start) * 1000.0,
        )

        async def _cancel_and_await(task: asyncio.Task[Any]) -> None:
            task.cancel()
            try:
                await task
            except (asyncio.CancelledError, Exception):  # noqa: BLE001
                pass

        runner_lifecycle.start()
        try:
            yield
        finally:
            await sio.close()
            # Stop producers before draining owners, while runner maintenance
            # and transports can still stop runs and publish terminal records.
            scheduler.stop()
            operations_analytics_scheduler.stop()
            await _cancel_and_await(scheduler_task)
            await _cancel_and_await(operations_analytics_task)
            # Prevent startup recovery from registering a new chat while the
            # ordinary chat registry is being drained.
            await _cancel_and_await(startup_agent_board_recovery_task)
            await _cancel_and_await(startup_operations_analytics_session_cleanup_task)
            await _shutdown_active_chats(engine)
            await scheduler.shutdown()
            await operations_analytics_scheduler.shutdown()
            await runner_lifecycle.close()
            await _cancel_and_await(startup_search_reconciliation_task)
            await search_index_runtime.stop()
            await _cancel_and_await(event_loop_lag_task)
            await _cancel_and_await(pat_ensure_task)
            await _cancel_and_await(payload_cleanup_task)
            try:
                await get_payload_log_store().aclose()
            except Exception:
                logger.debug("payload log store close failed", exc_info=True)
            await _cancel_and_await(sandbox_reap_task)
            await _cancel_and_await(published_app_reconcile_task)
            await _cancel_and_await(app_dev_port_reconcile_task)
            await _cancel_and_await(startup_sandbox_cleanup_task)
            await _cancel_and_await(startup_archive_tmp_cleanup_task)
            await _cancel_and_await(startup_workflow_snapshot_reap_task)
            await _cancel_and_await(analytics_cleanup_task)
            await _cancel_and_await(asset_cleanup_task)
            await _cancel_and_await(transfer_sweeper_task)
            # 在途传输的临时文件跟着进程一起走，不留到下次启动。
            try:
                get_computer_transfer_store().discard_all()
            except (AssertionError, Exception):  # noqa: BLE001
                pass
            if trends_rollup_task is not None:
                await _cancel_and_await(trends_rollup_task)
            await _cancel_and_await(flush_task)
            await get_runner_adapter().client.close()
            await get_runner_redis().aclose()
            await close_license_client()
            await close_auth()
            engine._network_monitor.stop()
            # 关停前最后 flush 一次，避免丢失最近 5 秒内的 last_used 更新
            try:
                from .api_key_middleware import flush_buffer_once

                flush_buffer_once(api_key_store, api_key_buffer)
            except Exception:
                logger.debug("final api key flush failed", exc_info=True)
            route_proxy = getattr(app.state, "session_route_proxy", None)
            if route_proxy is not None:
                try:
                    await route_proxy.close()
                except Exception:
                    logger.debug("session route proxy close failed", exc_info=True)
            try:
                await session_port_proxy.close_proxy_client()
            except Exception:
                logger.debug("session port proxy close failed", exc_info=True)
            # 释放 auth/api_keys/scheduled_tasks/prod_solution/workspace_assistant/multica
            # 这 6 个 ORM store 共享的连接池(PG 模式下必须显式 dispose,否则连接不释放)。
            try:
                from .db import dispose_all as dispose_db_engines

                dispose_db_engines()
            except Exception:
                logger.debug("db engine dispose failed", exc_info=True)

    # FastAPI app — disable default /docs (CDN); use routes/swagger + local /static
    app = FastAPI(
        title="Agent Server", docs_url=None, redoc_url=None, lifespan=_lifespan
    )
    app.include_router(sio.router())
    app.state.session_route_proxy = SessionRouteProxy(get_session_service_route_store())

    @app.exception_handler(HTTPException)
    async def handle_http_exception(request: Request, exc: HTTPException) -> Response:
        """让浏览器 OAuth 回调失败时显示可操作的中文页面。

        blade-auth-client 的状态令牌只在一次登录流程内有效；用户刷新旧回调页、
        服务重启或回调落到另一进程时会返回 ``Invalid state``。直接把 FastAPI
        默认 JSON 展示给插件用户既不友好，也无法提示正确的恢复动作。
        API 请求仍保持 JSON 语义，普通浏览器导航则返回中文重试页面。
        """
        # blade-auth-client 在不同版本中曾返回 ``Invalid state``、
        # ``invalid_state`` 或带额外上下文的同类错误；这些都属于同一个
        # 一次性 OAuth 回调失效场景，不能把内部英文原样泄露给用户。
        if _is_invalid_oauth_state_detail(exc.detail):
            accepts = request.headers.get("accept", "")
            # 网关转发时可能会去掉 `/api/auth` 前缀，回调路径只要以
            # `/callback` 结尾即可按浏览器页面处理。
            is_oauth_callback = request.url.path.endswith("/callback")
            if "text/html" in accepts or is_oauth_callback:
                return HTMLResponse(
                    """<!doctype html><html lang=\"zh-CN\"><meta charset=\"utf-8\">
<title>登录状态已失效</title><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">
<style>body{font-family:-apple-system,BlinkMacSystemFont,\"Segoe UI\",sans-serif;background:#f7f8fa;color:#202124;display:grid;place-items:center;min-height:100vh;margin:0}.card{max-width:420px;margin:24px;padding:32px;border:1px solid #e5e7eb;border-radius:16px;background:#fff;box-shadow:0 8px 30px #00000012}h1{font-size:20px;margin:0 0 12px}p{line-height:1.7;color:#5f6368}a{display:inline-block;margin-top:12px;padding:10px 16px;border-radius:8px;background:#2563eb;color:#fff;text-decoration:none}</style>
<main class=\"card\"><h1>登录状态已失效</h1><p>这次授权链接已经过期，或登录服务刚刚重启。请关闭此页面，在插件中重新点击“登录”，不要使用旧的回调页面。</p><a href=\"/\">返回首页</a></main></html>""",
                    status_code=400,
                )
            return JSONResponse(status_code=400, content={"detail": "登录状态已失效，请重新登录"})
        return JSONResponse(status_code=exc.status_code, content={"detail": exc.detail}, headers=exc.headers)

    @app.middleware("http")
    async def route_session_to_owner(request: Request, call_next):
        proxy = request.app.state.session_route_proxy
        return await proxy.dispatch(request, call_next)

    @app.exception_handler(LegacySessionLayoutError)
    async def handle_legacy_session_layout_error(
        request: Request, exc: LegacySessionLayoutError
    ) -> JSONResponse:
        del request
        return JSONResponse(
            status_code=410,
            content={
                "detail": "session uses a legacy layout and cannot be opened",
                "session_id": exc.session_id,
            },
        )

    @app.exception_handler(UserHomeUnavailableError)
    async def handle_user_home_unavailable(
        request: Request, exc: UserHomeUnavailableError
    ) -> JSONResponse:
        del request
        return JSONResponse(status_code=503, content={"detail": str(exc)})

    from blade_agent.host.sessions.runtime_index import RuntimeLifecycleError

    @app.exception_handler(RuntimeLifecycleError)
    async def handle_runtime_unavailable(
        request: Request, exc: RuntimeLifecycleError
    ) -> JSONResponse:
        del request
        return JSONResponse(status_code=503, content={"detail": str(exc)})

    # GZip 压缩：JSON API 与前端 JS/CSS 收益明显；SSE(text/event-stream) 由中间件默认排除
    app.add_middleware(_RangeAwareGZipMiddleware, minimum_size=1024, compresslevel=6)
    app.add_middleware(
        SessionMiddleware,
        secret_key=session_secret,
        https_only=auth.config.cookie.secure,
        same_site="lax",
        max_age=SESSION_MAX_AGE_SECONDS,
    )
    # API key middleware：在 SessionMiddleware 之后注册（add_middleware 倒序应用，
    # 实际执行顺序是 API key → Session）；让 Bearer 鉴权先于 cookie 跑。
    app.add_middleware(
        ApiKeyAuthMiddleware,
        store=get_api_key_store(),
        user_db=get_user_db(),
        buffer=get_api_key_last_used_buffer(),
    )
    # Last registered runs first: whoami must reserve capacity before PAT
    # middleware can verify/provision. This pool is not used by business routes.
    app.add_middleware(AuthBridgeAdmission)
    # The existing CORS policy must also cover early API-key admission errors.
    cors_options: _CorsOptions = {
        "allow_origins": ["*"],
        "allow_credentials": True,
        "allow_methods": ["*"],
        "allow_headers": ["*"],
        "expose_headers": [
            "Retry-After",
            "X-Request-ID",
        ],
    }
    app.add_middleware(CORSMiddleware, **cors_options)
    http_budgets = HTTPBudgets()
    admission_rejection = CORSMiddleware(overload_response(), **cors_options)
    app.add_middleware(
        HTTPAdmission, budgets=http_budgets, rejection_app=admission_rejection
    )

    # API Key → /me override: blade-auth-client 的 /me 只认 JWT/cookie，
    # 不读 api_key_middleware 注入的 request.state.api_key_user。
    # 在 SDK router 之前注册同路径，FastAPI 先匹配先生效。
    @app.get("/api/auth/me")
    async def api_key_me_override(request: Request):
        from .auth import AuthenticatedUser, User as UserModel, resolve_admin

        api_key_user: UserModel | None = getattr(request.state, "api_key_user", None)
        if api_key_user is not None:
            # 和其他管理员入口共用同一个 resolver：env 白名单、v3 PAT 带出的 BO
            # 表态都要照常生效，只有 bootstrap 兜底被 via_api_key 关掉。
            api_key_claims = getattr(request.state, "api_key_claims", None)
            is_admin = resolve_admin(
                get_user_db(),
                AuthenticatedUser(
                    user_id=api_key_user.id,
                    username=api_key_user.username,
                    avatar_url=api_key_user.avatar_url,
                    claims=api_key_claims if isinstance(api_key_claims, dict) else None,
                    via_api_key=True,
                ),
            )
            return {
                "id": api_key_user.id,
                "username": api_key_user.username,
                "display_name": api_key_user.username,
                "avatar_url": api_key_user.avatar_url,
                "token": None,
                "auth_type": "api_key",
                "is_admin": is_admin,
            }
        # 非 API Key 请求 → 放行给后面的 SDK /me
        from .auth_setup import authenticate_request

        try:
            auth_user = await authenticate_request(request, allow_query_token=True)
            from .auth import resolve_admin

            claims_map = auth_user.claims if isinstance(auth_user.claims, dict) else {}
            is_admin = resolve_admin(get_user_db(), auth_user)
            await ensure_user_pat_async(
                auth_user.user_id,
                bearer_token=auth_user.token,
            )
            # display_name 取 OIDC name claim（Casdoor displayName=真实姓名）；
            # 飞书登录时 username 是 open_id (on_xxx)，不能直接当展示名。
            display_name = (
                claims_map.get("name")
                or claims_map.get("preferred_username")
                or auth_user.username
            )
            return {
                "id": auth_user.user_id,
                "username": auth_user.username,
                "display_name": display_name,
                "avatar_url": auth_user.avatar_url,
                "token": auth_user.token or None,
                "auth_type": "casdoor",
                "is_admin": is_admin,
            }
        except HTTPException as exc:
            # license 门等显式 HTTPException（如 403 证书无效）须原样透传，
            # 否则被下面的兜底吞成 401，前端只见"未登录"而看不到证书提示。
            return JSONResponse(
                status_code=exc.status_code,
                content={"detail": exc.detail},
                headers=exc.headers,
            )
        except Exception:
            return JSONResponse(
                status_code=500, content={"detail": "Internal Server Error"}
            )

    # REST routes
    app.include_router(config.router)
    app.include_router(endpoints.router)
    app.include_router(health.router)
    app.include_router(internal_auth.router)
    app.include_router(internal_daemon_call.router)
    app.include_router(internal_runner.router)
    app.include_router(internal_examples.router)
    from .runner_maintenance import router as runner_maintenance_router

    app.include_router(runner_maintenance_router)
    from .runner_finalization import create_finalization_router

    app.include_router(create_finalization_router())
    app.include_router(auth.router, prefix="/api/auth")
    app.include_router(extension_auth.router)
    app.include_router(sdk_auth.router)
    app.include_router(extension_chat.router)
    app.include_router(gis.router)
    app.include_router(skill_data.router)
    app.include_router(solution_name.router)
    app.include_router(sessions.router)
    from .routes.anonymous_sessions import router as anonymous_sessions_router
    app.include_router(anonymous_sessions_router)
    from .routes.session_configuration import router as session_configuration_router
    app.include_router(session_configuration_router)
    app.include_router(chat_groups.router)
    app.include_router(sessions_files.router)
    # The migrated handlers run in the Go gateway. Keep their FastAPI
    # declarations only for the published OpenAPI contract; the stubs fail
    # closed if a direct Python request reaches them.
    app.include_router(go_schema.router)
    app.include_router(go_schema.user_settings_router)
    app.include_router(go_schema.public_config_router)
    app.include_router(go_schema.agent_board_router)
    if os.environ.get("BLADE_PUBLIC_SHARING", "").lower() == "true":
        app.include_router(go_schema.public_router)
    app.include_router(app_cli.router)
    app.include_router(authoring_validation.router)
    app.include_router(session_assets.router)
    app.include_router(session_browser.router)
    # Legacy cluster workers still run Python directly.  The standard runtime
    # nginx routes these paths to Go before reaching this fallback.
    app.include_router(resources.router)
    app.include_router(session_port_proxy.router)
    app.include_router(user_preferences.router)
    app.include_router(user_profile.router)
    app.include_router(admin_env.router)
    app.include_router(admin_asr.router)
    app.include_router(admin_model_config.router)
    app.include_router(admin_sandbox_limits.router)
    app.include_router(admin_nav.router)
    app.include_router(admin_web_access.router)
    app.include_router(admin_sentry.router)
    app.include_router(admin_site_visits.router)
    app.include_router(admin_ops.router)
    app.include_router(admin_dashboard.router)
    app.include_router(admin_model_probe.router)
    app.include_router(admin_env.readonly_router)
    app.include_router(api_keys.router)
    app.include_router(daemon.router)
    app.include_router(remote_computers.router)
    app.include_router(computer_transfers.session_router)
    app.include_router(computer_transfers.daemon_router)
    app.include_router(scheduled_tasks.router)
    app.include_router(solutions.router)
    app.include_router(solution_layouts.router)
    app.include_router(solutions.admin_router)
    app.include_router(skills.router)
    app.include_router(skills.skill_store_router)
    app.include_router(skills.session_skills_router)
    app.include_router(memories.router)
    app.include_router(payload_logs.router)
    app.include_router(stats.router)
    app.include_router(observability.router)
    # Static /api/published-apps/analytics must precede dynamic /{session_id}.
    app.include_router(app_analytics.router)
    app.include_router(published_apps.router)
    app.include_router(blade_os_deploy.router)
    app.include_router(market_publish.router)
    app.include_router(prod_solution.router)
    app.include_router(prod_agents.router)
    app.include_router(prod_users.router)
    app.include_router(prod_workspaces.router)
    app.include_router(app_dev_templates.router)
    app.include_router(agent_board_favorites.router)
    app.include_router(agent_board.router)
    app.include_router(chat_rooms.router)
    app.include_router(chat_room_agent_api.router)
    app.include_router(agent_board_file_ops.router)
    app.include_router(agent_board_git.router)
    app.include_router(registry.router)
    # Production nginx intercepts GET /api/search and sends it to Go. Keep the
    # Python route for the documented direct-uvicorn development topology.
    app.include_router(swagger.router)
    app.include_router(self_test.router)
    app.include_router(frontend_config.router)
    app.include_router(env.router)
    app.include_router(system_info.router)
    app.include_router(browser_routes.router)

    # 纯 WebSocket 端点：daemon connect
    @app.websocket("/ws/daemon")
    async def ws_daemon(websocket: WebSocket) -> None:
        await daemon_websocket_handler(
            websocket,
            daemon_registry=get_daemon_registry(),
            daemon_store=get_daemon_store(),
        )

    # 单容器多 uvicorn 时，其他 worker 通过这两个端点和 daemon worker 通信。
    # daemon RPC 从业务逻辑内部发起，不是独立 URL，nginx 无法按路径分流，
    # 所以转发必须在应用层做。两个端点都只在容器内可达：nginx 对
    # /internal/ 直接 404（见 docker/runtime/nginx.conf.template）。
    @app.post("/internal/daemon/rpc", include_in_schema=False)
    async def internal_daemon_rpc(payload: dict) -> JSONResponse:
        registry = get_daemon_registry()
        daemon_id = str(payload.get("daemon_id") or "")
        method = str(payload.get("method") or "")
        if not daemon_id or not method:
            return JSONResponse(
                status_code=400, content={"detail": "daemon_id and method are required"}
            )
        params = payload.get("params")
        try:
            timeout = float(payload.get("timeout", 120))
        except (TypeError, ValueError):
            return JSONResponse(
                status_code=400, content={"detail": "timeout must be a number"}
            )
        try:
            result = await registry.send_request(
                daemon_id, method, params, timeout=timeout
            )
        except DaemonVersionError as exc:
            return JSONResponse(status_code=410, content={"detail": str(exc)})
        except DaemonDisconnected as exc:
            return JSONResponse(status_code=409, content={"detail": str(exc)})
        except TimeoutError as exc:
            return JSONResponse(status_code=504, content={"detail": str(exc)})
        return JSONResponse({"result": result})

    @app.get("/internal/daemon/online", include_in_schema=False)
    async def internal_daemon_online(daemon_id: str) -> JSONResponse:
        # 这里故意用同步的本地判定：本进程就是 daemon worker，转发已关闭，
        # 不需要也不能再转一次（那会形成环路）。
        return JSONResponse({"online": get_daemon_registry().is_online(daemon_id)})

    @app.get("/internal/daemon/online-batch", include_in_schema=False)
    async def internal_daemon_online_batch(daemon_ids: str) -> JSONResponse:
        # 列表页要一次判定多台电脑，而又每 5 秒轮询一次。逐台转发会让内部
        # 连接数随设备数无界扇出，这里一次问完。
        registry = get_daemon_registry()
        ids = [item for item in daemon_ids.split(",") if item]
        return JSONResponse({"online": {i: registry.is_online(i) for i in ids}})

    @app.post("/internal/platform-config/reload", include_in_schema=False)
    async def internal_platform_config_reload(
        payload: PlatformConfigReloadPayload,
    ) -> JSONResponse:
        """其他 worker 告知某类平台级配置已变更，本进程回库里重新加载。

        nginx 对 ``/internal/`` 直接 404，
        容器外到不了这里。但同容器里还有沙盒等别的进程，所以**类别走白名单**——
        handler 会照着它去调 Engine 的 apply_*，不限制就成了一个能让任意进程
        触发任意配置重放的入口。白名单是 payload 的字段类型，非法类别进不到这里。

        重新加载会读库、并且可能去模型服务拉一次目录，都是同步 IO，所以整段
        丢到线程池里跑，不能压在事件循环上。

        收到后不再往外转：源头那一跳已经发给了全部 worker。
        """
        try:
            await asyncio.to_thread(apply_platform_config_reload, payload.kind)
        except Exception:
            logger.warning(
                "platform config reload failed: kind=%s", payload.kind, exc_info=True
            )
            return JSONResponse(status_code=500, content={"detail": "reload failed"})
        return JSONResponse({"ok": True})

    async def api_not_found(full_path: str) -> JSONResponse:
        del full_path
        return JSONResponse(status_code=404, content={"detail": "Not Found"})

    app.add_api_route(
        "/api/{full_path:path}",
        api_not_found,
        methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
        include_in_schema=False,
    )

    app.state.browser_manager = BrowserChannelManager()

    app.mount("/static", _CachedStaticFiles(directory=str(static_dir)), name="static")

    frontend_dist_dir = _resolve_frontend_dist_dir()
    if frontend_dist_dir.is_dir():
        app.state.frontend_dist_dir = frontend_dist_dir

        async def serve_frontend_root(request: Request) -> Response:
            return _serve_frontend(frontend_dist_dir, "", request.headers)

        async def serve_frontend_path(request: Request, full_path: str) -> Response:
            return _serve_frontend(frontend_dist_dir, full_path, request.headers)

        # HEAD is registered alongside GET: a page probe that receives 405 while
        # GET returns 200 reads as an outage, and the root document already
        # answers HEAD through its own route. Starlette's FileResponse drops the
        # body for HEAD, so this returns the same headers with no content.
        app.add_api_route(
            "/", serve_frontend_root, methods=["GET", "HEAD"], include_in_schema=False
        )
        app.add_api_route(
            "/{full_path:path}",
            serve_frontend_path,
            methods=["GET", "HEAD"],
            include_in_schema=False,
        )

    app.state.sio = sio
    return BackendMarker(HTTPAccessLog(HTTPMetrics(AppDomainOriginGuard(app))))  # type: ignore[return-value]
