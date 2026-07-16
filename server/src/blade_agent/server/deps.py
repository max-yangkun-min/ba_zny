"""Shared dependencies: Engine singleton, background session registry, auth."""

from __future__ import annotations

import asyncio
import dataclasses
import logging
import os
import threading
import time
from pathlib import Path
from typing import TYPE_CHECKING, Any

import httpx
from fastapi import HTTPException, Request

from blade_agent.host import Engine, EngineConfig
from blade_agent.host._engine_helpers import build_sandbox_config
from blade_agent.host.container_paths import container_workspace_path
from blade_agent.host.agent_biz_role import AgentBizRoleStore
from blade_agent.host.deploy import DeployManager
from blade_agent.host.sessions import PayloadLogStore
from blade_agent.host.memory import Mem0Client
from blade_agent.host.sandbox.docker_utils import rewrite_loopback_proxy
from blade_agent.host.skills.source_paths import SkillSourceConfig
from blade_agent.host.quick_scenarios import QuickScenarioStore
from blade_agent.host.agent_board import AgentBoardStore
from blade_agent.services.app_publish import PublishService
from blade_agent.services.blade_os_client import BladeOsClient
from blade_agent.services.multica import AgentPlatformService
from blade_agent.services.sandbox_port_pool import SandboxPortPool

from .api_key_middleware import LastUsedBuffer
from .api_keys import AUTO_CREATED_KEY_NAME, ApiKeyAlreadyExists, ApiKeyQuotaExceeded, ApiKeyStore
from blade_agent.host.sessions.runtime_index import SessionRuntimeIndex

from .daemon_store import DaemonStore
from .daemon_registry import DaemonRegistry
from .auth import PLATFORM_USER_ID, AuthenticatedUser, UserDB
from .auth_setup import authenticate_request, init_auth
from .scheduled_tasks import ScheduledTaskStore
from .scheduler import SchedulerService
from .prod_solution_store import ProdSolutionStore
from .session_access import SessionAccessHostStore
from .session_service_routes import (
    SessionServiceRouteStore,
    current_service_url_from_env,
)
from .workspace_assistant_store import WorkspaceAssistantSessionStore
from .runtime_model_config import RuntimeModelConfigStore

if TYPE_CHECKING:
    import socketio

logger = logging.getLogger(__name__)

_DEFAULT_LOOPBACK_API_URL = "http://127.0.0.1:8020"

_engine: Engine | None = None
_user_db: UserDB | None = None
_quick_scenario_store: QuickScenarioStore | None = None
_agent_board_store: AgentBoardStore | None = None
_api_key_store: ApiKeyStore | None = None
_daemon_store: DaemonStore | None = None
_daemon_registry: DaemonRegistry | None = None
_session_runtime_index: SessionRuntimeIndex | None = None
_api_key_last_used_buffer: LastUsedBuffer | None = None
_scheduled_task_store: ScheduledTaskStore | None = None
_scheduler: SchedulerService | None = None
_sandbox_port_pool: SandboxPortPool | None = None
_publish_service: PublishService | None = None
_prod_solution_store: ProdSolutionStore | None = None
_agent_biz_role_store: AgentBizRoleStore | None = None
_agent_platform_service: AgentPlatformService | None = None
_workspace_assistant_session_store: WorkspaceAssistantSessionStore | None = None
_background_sessions: dict[str, asyncio.Task] = {}
_pending_user_messages: dict[str, list[str]] = {}
_runtime_env_store: "RuntimeEnvStore | None" = None
_session_access_host_store: SessionAccessHostStore | None = None
_session_service_route_store: SessionServiceRouteStore | None = None
_socketio_server: "socketio.AsyncServer | None" = None
_runtime_model_config_store: RuntimeModelConfigStore | None = None
_pat_mint_locks_guard = threading.Lock()
_pat_mint_locks: dict[str, threading.Lock] = {}


def _pat_mint_lock(user_id: str) -> threading.Lock:
    with _pat_mint_locks_guard:
        return _pat_mint_locks.setdefault(user_id, threading.Lock())


class RuntimeEnvStore:
    """会话级临时环境变量（如 seat_ip），由 chat:send 写入，不持久化。"""

    def __init__(self) -> None:
        self._store: dict[str, dict[str, str]] = {}

    def set(self, session_id: str, env: dict[str, str]) -> None:
        self._store[session_id] = dict(env)

    def get(self, session_id: str) -> dict[str, str]:
        return dict(self._store.get(session_id, {}))

    def clear(self, session_id: str) -> None:
        self._store.pop(session_id, None)


def _make_env_resolver(user_db: UserDB, runtime_store: RuntimeEnvStore, engine: Engine):
    """解析某次工具调用的用户环境变量。合并顺序（后者覆盖前者）：
    平台 global 桶 → 用户 global 桶 → 用户 <skill_id> 桶 → session_env
    → 会话 runtime_env → Blade CLI 注入（最后覆盖，内部 BLADE_* 不被覆盖）。

    平台桶由 admin 通过 /api/admin/env/global 配置，对所有用户生效；同名 key
    会被用户级配置覆盖（"默认值"语义）。Blade CLI 的 BLADE_API_URL /
    BLADE_API_TOKEN / BLADE_SESSION_ID 每次按当前用户与会话即时算，置于最终
    覆盖层，session_env / runtime_env 不能覆盖这些内部变量。session_env 是
    session 级持久配置；runtime_store 是 chat:send 级的临时存储（不带 runtime_env
    的请求会清空它）。返回值不含宿主 os.environ。"""

    def resolve(session_id: str, skill_id: str | None) -> dict[str, str]:
        merged: dict[str, str] = {}
        # 平台桶：所有用户共享，优先级最低，可被任何用户级配置覆盖
        merged.update(user_db.get_env_bucket(PLATFORM_USER_ID, "global"))
        user_id = engine._resolve_session_user_id(session_id)
        blade_cli_env: dict[str, str] = {}
        if user_id:
            merged.update(user_db.get_env_bucket(user_id, "global"))
            if skill_id:
                merged.update(user_db.get_env_bucket(user_id, skill_id))
        session = engine.get_session(session_id)
        if session is not None:
            merged.update(session.session_env or {})
        merged.update(runtime_store.get(session_id))
        if user_id:
            blade_cli_env.update(compose_blade_cli_env(user_id, session_id=session_id))
        merged.update(blade_cli_env)
        return merged

    return resolve


def _make_session_api_key_resolver(engine: Engine):
    def resolve(session_id: str) -> str | None:
        user_id = engine._resolve_session_user_id(session_id)
        if not user_id:
            return None
        return _get_or_refresh_token(user_id, store=_api_key_store, bearer_token=None)

    return resolve


def _ensure_session_user_ports(
    engine: Engine,
    port_pool: SandboxPortPool,
    session_id: str,
) -> None:
    session = engine.session_manager.index.get(session_id)
    if session is None:
        return
    port_pool.ensure_user_block(session.user_id)
    drop = getattr(engine._execution_runtime, "drop_cached_runtime", None)
    if callable(drop):
        drop(session_id)


def init_deps(
    workspace: Path,
    skill_config: SkillSourceConfig,
    *,
    memory_client: Mem0Client | None = None,
) -> None:
    global _engine, _user_db, _quick_scenario_store, _agent_board_store
    global _runtime_env_store, _session_access_host_store, _session_service_route_store
    global _prod_solution_store
    global _api_key_store, _api_key_last_used_buffer, _daemon_store, _daemon_registry, _session_runtime_index
    global _scheduled_task_store, _scheduler
    global _sandbox_port_pool, _publish_service
    global _agent_biz_role_store
    global _agent_platform_service
    global _workspace_assistant_session_store
    global _runtime_model_config_store
    init_start = time.perf_counter()
    last_stage = init_start

    def mark_stage(stage: str) -> None:
        nonlocal last_stage
        now = time.perf_counter()
        logger.info(
            "init_deps stage %s finished in %.1f ms",
            stage,
            (now - last_stage) * 1000.0,
        )
        last_stage = now

    user_db = UserDB(workspace / ".sessions.db")
    runtime_model_config_store = RuntimeModelConfigStore(user_db)
    model_config_set = runtime_model_config_store.load(EngineConfig())
    config = model_config_set.default_entry.config
    mark_stage("load_runtime_model_config")
    engine = Engine(
        skill_source_paths=skill_config.source_paths,
        workspace_path=workspace,
        config=config,
        download_cache_path=skill_config.download_cache_path,
        memory_client=memory_client,
    )
    mark_stage("engine_construct")
    engine.apply_model_configs(
        tuple(entry.config for entry in model_config_set.entries),
        default_model=model_config_set.default_entry.config.model,
    )
    engine._pending_user_message_drainer = lambda sid: lambda: drain_pending_user_messages(sid)
    runtime_env_store = RuntimeEnvStore()
    session_access_host_store = SessionAccessHostStore()
    session_service_route_store = SessionServiceRouteStore(workspace / ".sessions.db")
    _engine = engine
    _user_db = user_db
    _runtime_env_store = runtime_env_store
    _session_access_host_store = session_access_host_store
    _session_service_route_store = session_service_route_store
    _quick_scenario_store = QuickScenarioStore(workspace / ".sessions.db")
    _agent_board_store = AgentBoardStore(workspace / ".sessions.db")
    _prod_solution_store = ProdSolutionStore(workspace / ".sessions.db")
    _agent_biz_role_store = AgentBizRoleStore(workspace / ".sessions.db")
    _agent_platform_service = AgentPlatformService(workspace / ".sessions.db")
    _workspace_assistant_session_store = WorkspaceAssistantSessionStore(workspace / ".sessions.db")
    _runtime_model_config_store = runtime_model_config_store
    _api_key_store = ApiKeyStore(workspace / ".sessions.db")
    _daemon_store = DaemonStore(workspace / ".sessions.db")
    _daemon_registry = DaemonRegistry()
    _session_runtime_index = SessionRuntimeIndex(workspace)
    mark_stage("store_construct")
    # 启动迁移：吊销遗留的活跃 v2 key，避免它们被 legacy 分支按 hash 旁路放行。
    _migrated_v2 = _api_key_store.revoke_active_v2_keys()
    if _migrated_v2:
        logger.info("revoked %d leftover active v2 api key(s) on startup", _migrated_v2)
    mark_stage("api_key_migration")
    _api_key_last_used_buffer = LastUsedBuffer()
    _scheduled_task_store = ScheduledTaskStore(workspace / ".sessions.db")
    _scheduler = SchedulerService(store=_scheduled_task_store, engine=engine)
    _sandbox_port_pool = SandboxPortPool(workspace / ".sessions.db")
    _publish_service = PublishService(
        engine=engine,
        deploy_manager=DeployManager(
            image=config.sandbox_image,
            config=build_sandbox_config(config),
            network_env_getter=lambda: engine._network_monitor.current,
        ),
        blade_os_client=BladeOsClient(),
    )
    mark_stage("service_construct")
    init_auth(user_db)
    mark_stage("auth_init")
    engine.set_env_resolver(_make_env_resolver(user_db, runtime_env_store, engine))
    engine.set_session_api_key_resolver(_make_session_api_key_resolver(engine))
    if config.gateway_mode:
        logger.info("LLM 鉴权模式: gateway（使用用户 PAT）")
    else:
        logger.info("LLM 鉴权模式: 直连（使用平台模型服务 API Key）")
    engine.set_session_access_host_resolver(session_access_host_store.get)
    current_service_url = current_service_url_from_env()
    if current_service_url:
        engine.set_session_create_callback(
            lambda sid, _user_id: session_service_route_store.bind(
                sid, current_service_url
            )
        )
        logger.info("session service routing enabled: current_service=%s", current_service_url)
    logger.info("init_deps finished in %.1f ms", (time.perf_counter() - init_start) * 1000.0)

    def _ensure_ports_and_refresh_runtime(sid: str) -> None:
        _ensure_session_user_ports(engine, get_sandbox_port_pool(), sid)

    engine.chat_orchestrator.set_port_allocator(_ensure_ports_and_refresh_runtime)


def get_engine() -> Engine:
    assert _engine is not None, "Engine not initialized"
    return _engine


def get_user_db() -> UserDB:
    assert _user_db is not None, "UserDB not initialized"
    return _user_db


def get_runtime_model_config_store() -> RuntimeModelConfigStore:
    assert _runtime_model_config_store is not None, "RuntimeModelConfigStore not initialized"
    return _runtime_model_config_store


def get_quick_scenario_store() -> QuickScenarioStore:
    assert _quick_scenario_store is not None, "QuickScenarioStore not initialized"
    return _quick_scenario_store


def get_agent_board_store() -> AgentBoardStore:
    assert _agent_board_store is not None, "AgentBoardStore not initialized"
    return _agent_board_store


def get_prod_solution_store() -> ProdSolutionStore:
    assert _prod_solution_store is not None, "ProdSolutionStore not initialized"
    return _prod_solution_store


def get_agent_biz_role_store() -> AgentBizRoleStore:
    assert _agent_biz_role_store is not None, "AgentBizRoleStore not initialized"
    return _agent_biz_role_store


def get_agent_platform_service() -> AgentPlatformService:
    assert _agent_platform_service is not None, "AgentPlatformService not initialized"
    return _agent_platform_service


def get_workspace_assistant_session_store() -> WorkspaceAssistantSessionStore:
    assert _workspace_assistant_session_store is not None, (
        "WorkspaceAssistantSessionStore not initialized"
    )
    return _workspace_assistant_session_store


def get_multica_service() -> AgentPlatformService:
    # Backward-compatible alias for existing callers.
    return get_agent_platform_service()


def get_background_sessions() -> dict[str, asyncio.Task]:
    return _background_sessions


def get_pending_user_messages() -> dict[str, list[str]]:
    return _pending_user_messages


def drain_pending_user_messages(session_id: str) -> list[str]:
    """取出并清空指定 session 的所有待处理用户补充消息。"""
    msgs = _pending_user_messages.pop(session_id, [])
    return msgs


def append_pending_user_message(session_id: str, message: str) -> None:
    """追加一条用户补充消息到指定 session 的待处理队列。"""
    _pending_user_messages.setdefault(session_id, []).append(message)


def get_runtime_env_store() -> RuntimeEnvStore:
    assert _runtime_env_store is not None, "RuntimeEnvStore not initialized"
    return _runtime_env_store


def get_session_access_host_store() -> SessionAccessHostStore:
    assert _session_access_host_store is not None, "SessionAccessHostStore not initialized"
    return _session_access_host_store


def get_session_service_route_store() -> SessionServiceRouteStore | None:
    return _session_service_route_store


def set_socketio_server(sio: "socketio.AsyncServer") -> None:
    global _socketio_server
    _socketio_server = sio


def get_socketio_server() -> "socketio.AsyncServer":
    assert _socketio_server is not None, "Socket.IO server not initialized"
    return _socketio_server


def get_api_key_store() -> ApiKeyStore:
    assert _api_key_store is not None, "ApiKeyStore not initialized"
    return _api_key_store


def get_daemon_store() -> DaemonStore:
    assert _daemon_store is not None, "DaemonStore not initialized"
    return _daemon_store


def get_session_runtime_index() -> SessionRuntimeIndex:
    assert _session_runtime_index is not None, "SessionRuntimeIndex not initialized"
    return _session_runtime_index


def get_daemon_registry() -> DaemonRegistry:
    assert _daemon_registry is not None, "DaemonRegistry not initialized"
    return _daemon_registry


def get_api_key_last_used_buffer() -> LastUsedBuffer:
    assert _api_key_last_used_buffer is not None, "ApiKey last_used buffer not initialized"
    return _api_key_last_used_buffer


def get_sandbox_port_pool() -> SandboxPortPool:
    assert _sandbox_port_pool is not None, "SandboxPortPool not initialized"
    return _sandbox_port_pool


def get_publish_service() -> PublishService:
    assert _publish_service is not None, "PublishService not initialized"
    return _publish_service


# ── Gitea PAT 经纪：向 bo 内部端点按 OAuth sub 取该用户的 Gitea PAT ──
# bo 在登录时已积极建号+签 PAT，这里只是取回（bo 对已有凭证走快路径）。注入沙盒
# （GIT_ACCESS_TOKEN）让 skill 能 git push/pull，并在 API Keys 面板展示。
# 进程内 TTL 缓存：命中不打 bo；成功缓存久点、失败/未配缓存短点。
# ⚠️ 热路径（compose_blade_cli_env ← resolve）是同步函数、跑在事件循环线程上，
#   绝不能在其中同步 httpx.post（会冻结整个事件循环最长 timeout 秒，卡住所有并发
#   请求）。故：缓存 miss 时只**调度后台刷新**（run_in_executor，离开事件循环），
#   本次返回 stale/None，下次工具调用即命中新值。REST 列表路由是同步 def，FastAPI
#   会把它放线程池跑，那里可直接 blocking=True 取最新值。
# ponytail: 全局 dict 缓存，无上限、无跨进程失效；撤销后最多 stale 600s。
#           真要即时失效/多副本一致再换共享缓存或失效广播。
_GITEA_PAT_TTL_OK = 600.0
_GITEA_PAT_TTL_MISS = 30.0
_GITEA_URL_KEYS = ("GITEA_URL", "GITEA_HOST")
_GITEA_TOKEN_KEYS = ("GIT_PASSWORD", "GIT_ACCESS_TOKEN", "GITEA_TOKEN")


@dataclasses.dataclass(frozen=True, slots=True)
class GiteaCredential:
    token: str
    base_url: str = ""
    username: str = ""


_gitea_cred_cache: dict[str, tuple[float, GiteaCredential | None]] = {}
_gitea_cred_inflight: set[str] = set()
_gitea_cred_lock = threading.Lock()


def _gitea_credential_from_payload(data: object) -> GiteaCredential | None:
    if not isinstance(data, dict):
        return None
    token = data.get("token") or ""
    if not token:
        return None
    return GiteaCredential(
        token=str(token),
        base_url=str(data.get("gitea_base_url") or "").rstrip("/"),
        username=str(data.get("gitea_username") or ""),
    )


def _auth_uses_mock() -> bool:
    try:
        from .auth_setup import get_auth

        return bool(getattr(get_auth().config.oauth, "mock", False))
    except Exception:
        return False


def _first_non_empty_env_value(*envs: dict[str, str], names: tuple[str, ...]) -> str:
    for env in envs:
        for name in names:
            value = env.get(name)
            if value:
                return value.strip()
    return ""


def _configured_gitea_credential(user_id: str, user_db: UserDB) -> GiteaCredential | None:
    user_env = user_db.get_env_bucket(user_id, "global")
    platform_env = user_db.get_env_bucket(PLATFORM_USER_ID, "global")
    process_env = dict(os.environ)
    base_url = _first_non_empty_env_value(
        user_env, platform_env, process_env, names=_GITEA_URL_KEYS
    )
    token = _first_non_empty_env_value(
        user_env, platform_env, process_env, names=_GITEA_TOKEN_KEYS
    )
    if not base_url or not token:
        return None
    return GiteaCredential(token=token, base_url=base_url.rstrip("/"))


def _bo_public_base_url() -> str:
    try:
        from .auth_setup import get_auth

        auth = get_auth()
        if getattr(auth.config.oauth, "mock", False):
            return ""
        endpoint = getattr(auth.config.oauth, "internal_endpoint", "")
    except Exception:
        endpoint = ""
    return str(endpoint or "").strip()


def _fetch_gitea_cred_from_bo_user_token(
    bearer_token: str | None,
) -> GiteaCredential | None:
    """用当前用户的 BO bearer token 读取自己的 Gitea 凭证。

    这是设置页的首选路径：用户只要通过 BO 登录，BA 不需要额外配置
    ``BLADE_BO_INTERNAL_SECRET``，也不需要在环境变量表单里手填 Gitea token。
    """
    token = (bearer_token or "").strip()
    base = _bo_public_base_url()
    if not token or not base:
        return None
    try:
        resp = httpx.get(
            base.rstrip("/") + "/api/v1/gitea/pat",
            headers={"Authorization": f"Bearer {token}"},
            timeout=3.0,
        )
        if resp.status_code == 200:
            return _gitea_credential_from_payload(resp.json())
    except httpx.HTTPError as exc:
        logger.warning("fetch gitea cred from bo user endpoint failed: %s", exc)
        return None
    except ValueError:
        logger.warning("bo user gitea pat 200 with non-JSON body")
        return None
    if resp.status_code not in (401, 403, 404, 503):
        logger.warning("bo user gitea pat returned %s: %s", resp.status_code, resp.text[:200])
    return None


def _fetch_gitea_cred_from_bo(sub: str) -> GiteaCredential | None:
    base = os.environ.get("BLADE_BO_INTERNAL_URL", "").strip()
    secret = os.environ.get("BLADE_BO_INTERNAL_SECRET", "").strip()
    if not base or not secret:
        return None
    try:
        resp = httpx.post(
            base.rstrip("/") + "/api/v1/internal/gitea/pat",
            headers={"X-Internal-Secret": secret},
            json={"sub": sub},
            timeout=3.0,
        )
        if resp.status_code == 200:
            return _gitea_credential_from_payload(resp.json())
    except httpx.HTTPError as exc:
        logger.warning("fetch gitea cred from bo failed: %s", exc)
        return None
    except ValueError:
        logger.warning("bo gitea pat 200 with non-JSON body")
        return None
    if resp.status_code not in (403, 404, 503):
        logger.warning("bo gitea pat returned %s: %s", resp.status_code, resp.text[:200])
    return None


def _refresh_gitea_cred(user_id: str, *, bearer_token: str | None = None) -> GiteaCredential | None:
    """同步取 BO Gitea 凭证并回填缓存。只在线程池/executor 里跑。"""
    user_db = _user_db
    cred = _configured_gitea_credential(user_id, user_db) if user_db is not None else None
    if cred is None and not _auth_uses_mock():
        cred = _fetch_gitea_cred_from_bo_user_token(bearer_token)
        if cred is None:
            sub = user_db.get_casdoor_subject_for_user(user_id) if user_db is not None else None
            cred = _fetch_gitea_cred_from_bo(sub) if sub else None
    ttl = _GITEA_PAT_TTL_OK if cred else _GITEA_PAT_TTL_MISS
    _gitea_cred_cache[user_id] = (time.monotonic() + ttl, cred)
    return cred


def _schedule_gitea_cred_refresh(user_id: str, *, bearer_token: str | None = None) -> None:
    with _gitea_cred_lock:
        if user_id in _gitea_cred_inflight:
            return
        _gitea_cred_inflight.add(user_id)

    def _run() -> None:
        try:
            _refresh_gitea_cred(user_id, bearer_token=bearer_token)
        finally:
            with _gitea_cred_lock:
                _gitea_cred_inflight.discard(user_id)

    try:
        asyncio.get_running_loop().run_in_executor(None, _run)
    except RuntimeError:
        _run()


def get_gitea_credential(
    user_id: str,
    *,
    blocking: bool = False,
    bearer_token: str | None = None,
) -> GiteaCredential | None:
    """取该用户经 bo 经纪人签发的 Gitea 完整凭证（token + base_url + username）。

    blocking=False（默认，事件循环热路径）：miss 时只调度后台刷新、返回 stale/None。
    blocking=True（REST 同步路由，已在线程池）：miss 时同步刷新、返回最新值。
    """
    now = time.monotonic()
    hit = _gitea_cred_cache.get(user_id)
    if hit is not None and hit[0] > now and (hit[1] is not None or not bearer_token):
        return hit[1]
    if blocking:
        return _refresh_gitea_cred(user_id, bearer_token=bearer_token)
    _schedule_gitea_cred_refresh(user_id, bearer_token=bearer_token)
    return hit[1] if hit is not None else None


def get_gitea_pat(user_id: str, *, blocking: bool = False) -> str | None:
    """兼容接口：只返回 token 字符串。"""
    cred = get_gitea_credential(user_id, blocking=blocking)
    return cred.token if cred else None


def _sandbox_gitea_url(fallback: str) -> str:
    """沙盒可达的 Gitea 地址。

    优先 ``BLADE_SANDBOX_GITEA_URL``（部署方按宿主发布端口配，如
    ``http://host.docker.internal:30030``）。bo 下发的 ``base_url`` 是 bo 自己够
    gitea 用的 compose 内网名（如 ``http://gitea:3000``），沙盒在独立 bridge 网络
    解析不了，直接注进去 git 会连不上——故沙盒侧统一用这个 env 覆盖。未配则回退
    bo 的值（保持旧行为）。
    """
    return os.environ.get("BLADE_SANDBOX_GITEA_URL", "").strip() or (fallback or "")


def sync_gitea_env_bucket(
    user_id: str,
    *,
    blocking: bool = True,
    bearer_token: str | None = None,
) -> GiteaCredential | None:
    """把 BO 下发的 Gitea 地址和令牌回填到用户全局环境变量。

    设置页展示的是持久化的用户 global bucket；运行时临时注入不会显示在这里。
    因此在用户打开环境变量设置时，若 BO 已能返回凭证，就自动补齐
    ``GITEA_URL`` / ``GITEA_TOKEN``，但不覆盖用户手动填写的值。
    """
    user_db = _user_db
    if user_db is None:
        return None
    existing = _configured_gitea_credential(user_id, user_db)
    if existing is not None:
        return existing
    cred = get_gitea_credential(user_id, blocking=blocking, bearer_token=bearer_token)
    if cred is None:
        return None

    current = user_db.get_env_bucket(user_id, "global")
    updated = dict(current)
    gitea_url = _sandbox_gitea_url(cred.base_url)  # 面板里回填沙盒可达地址，别塞 gitea:3000
    # 与 compose_blade_cli_env 的 guard 一致：GITEA_URL 或 GITEA_HOST 任一存在都算用户已配，
    # 不回填（否则会盖住用户手设的 GITEA_HOST——提示词用 ${GITEA_URL:-$GITEA_HOST}）。
    if gitea_url and not (updated.get("GITEA_URL") or updated.get("GITEA_HOST")):
        updated["GITEA_URL"] = gitea_url
    if cred.token and not updated.get("GITEA_TOKEN"):
        updated["GITEA_TOKEN"] = cred.token
    if updated != current:
        user_db.set_env_bucket(user_id, "global", updated)
    return cred


def _get_or_refresh_token(
    user_id: str,
    *,
    store: "ApiKeyStore | None",
    bearer_token: str | None,
) -> str | None:
    stored = store.first_active_v3_plaintext(user_id) if store is not None else None
    if stored is not None:
        return stored
    return _mint_session_pat(user_id, bearer_token=bearer_token)


def revoke_stale_mock_keys(store: "ApiKeyStore") -> None:
    """启动时调用：mock 模式下 revoke 所有活跃 v3 key。

    临时 workaround，等 blade-oauth SDK 改为写死 mock 签名密钥后可删除。

    背景：当前 blade-auth-client mock 模式用进程内内存字典 (_MOCK_PAT_REGISTRY)
    存放签发的 PAT。重启后内存清空，但 SQLite user_api_keys 表里的旧 token 还在。
    compose_blade_cli_env 优先从 SQLite 取 key 注入沙盒，沙盒拿旧 token 调 API
    → _verify_mock 在内存里查不到 → 401。

    清理后，下次创建沙盒时 _mint_session_pat 会签发新 token（内存 + 可用），
    下次用户登录时 _ensure_mock_api_key 会重建 SQLite 记录。
    """
    from .auth_setup import get_auth

    auth = get_auth()
    if not auth.config.oauth.mock:
        return
    count = store.revoke_active_v3_keys()
    if count:
        logger.info("revoked %d stale mock v3 API keys on startup", count)


def compose_blade_cli_env(user_id: str, *, session_id: str | None = None, bearer_token: str | None = None) -> dict[str, str]:
    """生成 Blade CLI 用的环境变量，写入 RuntimeEnvStore 后由沙盒透传。

    URL 决策顺序：
    1. ``BLADE_PUBLIC_API_URL`` 覆盖（生产反向代理场景）
    2. 否则默认 ``http://127.0.0.1:8020``，沙盒启用时复用 docker_utils 的
       loopback 改写（→ ``host.docker.internal``），使容器内可达宿主后端

    Token 取该用户 ``created_at`` 最早且 ``plaintext IS NOT NULL`` 的活跃 key。
    无可用 token 时只设 URL，由 CLI 自身报错给出修复指引。
    """
    env: dict[str, str] = {}

    override = os.environ.get("BLADE_PUBLIC_API_URL", "").strip()
    if override:
        env["BLADE_API_URL"] = override
    else:
        base = _DEFAULT_LOOPBACK_API_URL
        env["BLADE_API_URL"] = rewrite_loopback_proxy(base)

    store = _api_key_store
    # 沙盒内 blade CLI 回调本服务需要 token：优先用历史本地 key；如果调用方传入
    # 当前请求 bearer，则向 blade-oauth 现签一枚用户级 PAT。
    token = _get_or_refresh_token(user_id, store=store, bearer_token=bearer_token)
    if token:
        env["BLADE_API_TOKEN"] = token
    else:
        logger.warning("blade cli env: no token available for user %s", user_id)
    git_cred = get_gitea_credential(user_id)
    if git_cred:
        # 只在用户 env bucket 没有显式配置时才注入 BO 凭证，避免覆盖用户设置
        user_db_ref = _user_db
        user_env: dict[str, str] = {}
        platform_env: dict[str, str] = {}
        if user_db_ref is not None:
            user_env = user_db_ref.get_env_bucket(user_id, "global")
            platform_env = user_db_ref.get_env_bucket(PLATFORM_USER_ID, "global")
        has_user_token = bool(
            user_env.get("GIT_ACCESS_TOKEN") or user_env.get("GITEA_TOKEN") or user_env.get("GIT_PASSWORD")
            or platform_env.get("GIT_ACCESS_TOKEN") or platform_env.get("GITEA_TOKEN") or platform_env.get("GIT_PASSWORD")
        )
        if not has_user_token:
            env["GIT_ACCESS_TOKEN"] = git_cred.token
        gitea_url = _sandbox_gitea_url(git_cred.base_url)
        if gitea_url:
            has_user_url = bool(
                user_env.get("GITEA_URL") or user_env.get("GITEA_HOST")
                or platform_env.get("GITEA_URL") or platform_env.get("GITEA_HOST")
            )
            if not has_user_url:
                env["GITEA_URL"] = gitea_url
    # BLADE_API_URL 或 GITEA_URL 任一走 host.docker.internal 时都要加 NO_PROXY：
    # 沙盒透传宿主代理，否则到 host-gateway 的 git/http 会被代理拦（Codex #1114）。
    if "host.docker.internal" in env.get("BLADE_API_URL", "") or \
            "host.docker.internal" in env.get("GITEA_URL", ""):
        no_proxy = _append_no_proxy(os.environ.get("NO_PROXY") or os.environ.get("no_proxy"))
        env["NO_PROXY"] = no_proxy
        env["no_proxy"] = no_proxy
    if session_id:
        env["BLADE_SESSION_ID"] = session_id
        session_dir = container_workspace_path(session_id)
        env["MCP2CLI_CONFIG_DIR"] = f"{session_dir}/.agent/mcp2cli/config"
        env["MCP2CLI_CACHE_DIR"] = f"{session_dir}/.agent/mcp2cli/cache"
    return env


def _append_no_proxy(current: str | None) -> str:
    entries = [item.strip() for item in (current or "").split(",") if item.strip()]
    for item in ("host.docker.internal", "localhost", "127.0.0.1"):
        if item not in entries:
            entries.append(item)
    return ",".join(entries)


def _issue_blade_oauth_pat(*, bearer_token: str, name: str) -> tuple[str, dict[str, object]]:
    """Ask blade-oauth to issue an opaque v3 PAT for the bearer user."""
    from .auth_setup import get_auth

    if not bearer_token:
        raise RuntimeError("blade-oauth bearer token is required to issue PAT")
    endpoint = get_auth().config.oauth.internal_endpoint.rstrip("/")
    try:
        response = httpx.post(
            f"{endpoint}/api/v1/pat/v3",
            headers={"Authorization": f"Bearer {bearer_token}"},
            json={"name": name},
            timeout=5.0,
        )
    except httpx.HTTPError as exc:
        raise RuntimeError("blade-oauth PAT issuing service unavailable") from exc
    if response.status_code >= 500:
        raise RuntimeError("blade-oauth PAT issuing service unavailable")
    if response.status_code in {401, 403}:
        raise RuntimeError("current token is not accepted by blade-oauth for PAT issuing")
    if response.status_code >= 400:
        raise RuntimeError(f"blade-oauth PAT issuing failed: HTTP {response.status_code}")
    payload = response.json()
    token = str(payload.get("token") or "")
    if not token.startswith("sk-blade-v3-"):
        raise RuntimeError("blade-oauth returned invalid PAT")
    return token, payload


def _mint_session_pat(user_id: str, *, bearer_token: str | None = None) -> str | None:
    """为下游机器调用获取一枚用户 PAT。

    真模式通过当前请求 bearer 调 blade-oauth 签发；没有 bearer 时只能复用已保存的
    本地 key，或返回 None。mock 模式仍可用 SDK 内存 PAT 维持本地/CI 流程。
    """
    user_db = _user_db
    if user_db is None:
        return None
    user = user_db.get_by_id(user_id)
    if user is None:
        return None
    casdoor_sub = user_db.get_casdoor_subject_for_user(user_id)
    if not casdoor_sub:
        return None
    try:
        from blade_auth_client import CasdoorClaims

        from .auth_setup import get_auth

        auth = get_auth()
        if auth.config.oauth.mock:
            return auth.issue_personal_access_token(
                CasdoorClaims(sub=casdoor_sub, preferred_username=user.username),
                name="会话内部令牌",
            )
        if bearer_token:
            token, _ = _issue_blade_oauth_pat(
                bearer_token=bearer_token,
                name="会话内部令牌",
            )
            return token
        logger.warning("mint session pat skipped for user %s: no blade-oauth bearer token", user_id)
        return None
    except Exception:
        logger.warning("mint session pat failed for user %s", user_id, exc_info=True)
        return None


def ensure_user_pat(user_id: str, *, bearer_token: str | None = None) -> bool:
    """确保用户名下有活跃 PAT，没有则创建。返回是否新创建了。"""
    store = _api_key_store
    if store is None:
        return False
    with _pat_mint_lock(user_id):
        if store.first_active_v3_plaintext(user_id) is not None:
            return False
        plaintext = _mint_session_pat(user_id, bearer_token=bearer_token)
        if not plaintext:
            return False
        try:
            store.create_with_plaintext(user_id, AUTO_CREATED_KEY_NAME, plaintext)
            logger.info("auto-created PAT for user %s", user_id)
            return True
        except (ApiKeyQuotaExceeded, ApiKeyAlreadyExists) as exc:
            logger.warning("ensure_user_pat skipped for user %s: %s", user_id, exc)
            return False
        except Exception:
            logger.warning("ensure_user_pat failed for user %s", user_id, exc_info=True)
            return False


def ensure_all_users_have_pat() -> int:
    """遍历所有已知用户，确保每人名下有活跃 PAT。返回新创建的数量。"""
    user_db = _user_db
    if user_db is None:
        return 0
    try:
        from .auth_setup import get_auth

        if not get_auth().config.oauth.mock:
            logger.info(
                "bulk PAT ensure skipped: blade-oauth bearer token is unavailable outside request scope"
            )
            return 0
    except Exception:
        logger.debug("failed to inspect oauth mode for bulk PAT ensure", exc_info=True)
    created = 0
    for user_id in user_db.list_user_ids():
        if ensure_user_pat(user_id):
            created += 1
    return created


def get_registry_pat_for_user(user_id: str, *, bearer_token: str | None = None) -> str | None:
    """Return a PAT for BA-to-Skill-Registry calls on behalf of the user.

    调用方应传入请求携带的 blade-oauth v3 PAT/JWT（``AuthenticatedUser.token``）；
    本函数先取历史本地 key，否则用 bearer 向 blade-oauth 签发；mock 模式可即时
    签发内存 PAT。
    """
    store = _api_key_store
    with _pat_mint_lock(user_id):
        stored = store.first_active_v3_plaintext(user_id) if store is not None else None
        if stored is not None:
            return stored

        plaintext = _mint_session_pat(user_id, bearer_token=bearer_token)
        if plaintext is None or store is None:
            return plaintext

        # Socket authentication may be the first authenticated request for a user
        # (for example a client connecting directly with a blade-oauth PAT). Keep
        # the minted PAT so session-scoped chat, compaction, title, and memory tasks
        # can resolve the same user credential after the connect request ends.
        try:
            store.create_with_plaintext(user_id, AUTO_CREATED_KEY_NAME, plaintext)
        except (ApiKeyQuotaExceeded, ApiKeyAlreadyExists):
            raced = store.first_active_v3_plaintext(user_id)
            if raced is not None:
                return raced
        except Exception:
            logger.warning("failed to persist user PAT for %s", user_id, exc_info=True)
        return plaintext


def build_registry_auth_headers(auth_user: AuthenticatedUser) -> dict[str, str] | None:
    """Build ``Authorization: Bearer ...`` headers for BA→Skill-Registry calls.

    Prefers a registry PAT minted for this user (v3 via blade-oauth when possible),
    and falls back to the current request bearer token.

    Returns ``None`` when neither is available so the caller can decide whether
    to surface 401 or continue anonymously.
    """
    token = (
        get_registry_pat_for_user(auth_user.user_id, bearer_token=auth_user.token)
        or auth_user.token
    )
    if not token:
        return None
    return {"Authorization": f"Bearer {token}"}


async def upload_zip_to_registry(
    url: str,
    *,
    payload: bytes,
    filename: str,
    headers: dict[str, str] | None,
    params: dict[str, str] | None = None,
    data: dict[str, str] | None = None,
    auth_user: AuthenticatedUser | None = None,
    unauthenticated_message: str = "发布到商店需要登录",
    item_label: str = "item",
) -> dict[str, Any]:
    """POST a zip blob to the skill registry and return the parsed JSON response."""
    import io

    async with httpx.AsyncClient(timeout=httpx.Timeout(60)) as client:
        try:
            resp = await client.post(
                url,
                headers=headers,
                files={"file": (filename, io.BytesIO(payload), "application/zip")},
                data=data,
                params=params,
            )
            resp.raise_for_status()
            return resp.json()
        except httpx.HTTPStatusError as exc:
            if (
                auth_user is not None
                and auth_user.auth_type != "casdoor"
                and exc.response.status_code in {401, 403}
            ):
                raise HTTPException(409, unauthenticated_message) from exc
            detail = exc.response.text or "Upload failed"
            raise HTTPException(exc.response.status_code, detail) from exc
        except Exception as exc:
            raise HTTPException(502, f"Failed to upload {item_label}: {exc}") from exc


def get_scheduled_task_store() -> ScheduledTaskStore:
    assert _scheduled_task_store is not None, "ScheduledTaskStore not initialized"
    return _scheduled_task_store


def get_scheduler() -> SchedulerService:
    assert _scheduler is not None, "SchedulerService not initialized"
    return _scheduler


def get_payload_log_store() -> PayloadLogStore:
    engine = get_engine()
    store = getattr(engine, "_payload_log_store", None)
    assert store is not None, "PayloadLogStore not initialized"
    return store


async def get_current_auth(request: Request) -> AuthenticatedUser:
    return await authenticate_request(request)


async def get_current_auth_with_query_token(request: Request) -> AuthenticatedUser:
    return await authenticate_request(request, allow_query_token=True)


async def get_current_user_id(request: Request) -> str:
    return (await authenticate_request(request)).user_id


async def get_current_user_id_with_query_token(request: Request) -> str:
    return (await authenticate_request(request, allow_query_token=True)).user_id
