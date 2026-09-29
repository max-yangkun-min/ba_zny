"""Runtime, sandbox, and tool provider helpers for Engine."""

from __future__ import annotations

import asyncio
import hashlib
import logging
import os
import threading
import time
from collections.abc import AsyncIterator, Awaitable, Callable, Iterator, Sequence
from contextlib import asynccontextmanager, contextmanager
from types import SimpleNamespace
from pathlib import Path
from typing import Any

from blade_agent.core.events import EventHandler
from blade_agent.core.protocols.execution import (
    CommandRunner,
    ExecuteResult,
    FileSystem,
    SkillRunner,
)
from blade_agent.core.runtime.types import ToolResult
from .container_paths import AGENT_WORKSPACE_DIR_NAME
from .execution.bg_state import WAKE_STATUSES
from .sessions import is_daemon_backed
from .paths import register_user_home_path

from ._engine_helpers import build_sandbox_config, spawn_fork_agent
from .orchestrator.port_context import build_access_origin
from .service_endpoints import optional_service_url, public_service_url
from .sandbox import DockerSandboxProvider, SandboxCreateError, SandboxProvider
from .sandbox.daemon_provider import DaemonSandboxProvider
from .tool_host.workflow import WorkflowToolProvider
from .tool_host import (
    BashToolProvider,
    BuiltinToolProvider,
    FileToolProvider,
    ForkRequest,
    ForkToolProvider,
    SearchToolProvider,
    SkillReadToolProvider,
    WebAccessConfig,
    WebFetchProvider,
    WorkspaceToolProvider,
)

logger = logging.getLogger(__name__)


def _dev_extra_app_mounts() -> list[tuple[str, str]] | None:
    """通用应用挂载的部署级配置入口：读 BLADE_APPMIRRORD_EXTRA_APP_MOUNT
    （格式 host_path1:container_path1,host_path2:container_path2,...，逗号分隔多组）
    把宿主目录只读挂进沙盒，供部署方接入某个大体积/受许可限制、不便打进公共沙盒
    镜像的 GUI 软件（配合 appmirrord/computer 使用）。"谁能挂什么"这层配置/授权
    系统本次不做（docs/specs/260721-generic-gui-app-mirror/requirements-wp2-wp3.md
    需求 3.4），环境变量就是当前阶段刻意选择的最小实现，不是待删的临时代码。
    未设置该环境变量时行为与现状完全一致。"""
    raw = os.environ.get("BLADE_APPMIRRORD_EXTRA_APP_MOUNT", "")
    if not raw:
        return None
    mounts: list[tuple[str, str]] = []
    for pair in raw.split(","):
        if ":" not in pair:
            continue
        host_path, container_path = pair.split(":", 1)
        # host_path 为空时，下游 docker_container_create.py 会拿 Path("") 去
        # safe_resolve_dir 解析——Path("") 等价于 Path(".")，解析出来的是
        # blade-agent 进程自己的当前工作目录，会被当成一条合法挂载只读绑进沙盒，
        # 而不是像其它格式错误的配置那样被拒绝/跳过（比如
        # BLADE_APPMIRRORD_EXTRA_APP_MOUNT=:/opt/apps/tool 这种漏写宿主路径的
        # 笔误）。container_path 为空同理，会绑到容器内空路径，交给 Docker
        # daemon 在挂载时报一个更难懂的错。两个字段都必须非空才收下这条配置。
        if not host_path or not container_path:
            continue
        mounts.append((host_path, container_path))
    return mounts or None

_DEFAULT_USER_FILES_ROOT = "/opt/box/files/users"
_SANDBOX_WARMUP_CONCURRENCY = 8
_SANDBOX_WARMUP_READY_TTL_SECONDS = 600.0
# 平台自己借用户沙盒时用的 session 标识：预热和仓库维护都不属于任何会话，
# 共用一个内部 runtime 目录，避免每种用途各留一个空目录。
_PLATFORM_SESSION_ID = ".warmup"


# 解析失败的负缓存：blade-os 短暂不可用、或用户目录尚未挂好时，成功结果由
# SessionManager.register_user_home() 永久缓存（见 ensure_session_user_home），
# 但失败此前没有任何缓存 —— 会导致文件面板的每次 list/read 都重打 blade-os。
# 这里只缓存“失败”一小段时间，成功仍交给 SessionManager 这个唯一来源。
_USER_HOME_FAIL_TTL = 30.0
_USER_HOME_RETRY_DELAYS = (0.2, 0.5)
_user_home_fail_cache: dict[str, float] = {}
_user_home_cache_lock = threading.Lock()
# 复用同一个进程级 httpx.Client，使 TLS/SSL 上下文只构建一次，而不是每次请求都
# 重建（文件面板每次 list/read 都会走到这里，重建 SSL 上下文在高并发下占用可观
# CPU）。base_url/token 来自进程启动时固定的环境变量，故用不轮换的懒汉单例，
# 避免“一个线程正在请求、另一个线程把 client 关掉替换”的并发生命周期竞态。
_blade_os_client: Any = None
_blade_os_client_lock = threading.Lock()


class UserHomeUnavailableError(SandboxCreateError):
    """Blade OS is configured but its authoritative user home is unavailable."""


def _blade_os_http_client(base_url: str, service_token: str) -> Any:
    global _blade_os_client
    import httpx

    with _blade_os_client_lock:
        if _blade_os_client is None:
            headers = (
                {"Authorization": f"Bearer {service_token}"} if service_token else {}
            )
            _blade_os_client = httpx.Client(
                base_url=base_url, timeout=5, headers=headers
            )
        return _blade_os_client


def _resolve_user_home_uncached(
    user_id: str, base_url: str, service_token: str
) -> Path | None:
    try:
        client = _blade_os_http_client(base_url, service_token)
        for retry_delay in (*_USER_HOME_RETRY_DELAYS, None):
            try:
                resp = client.get(f"/api/v1/internal/resolve-user?sub={user_id}")
            except Exception:
                if retry_delay is None:
                    raise
                time.sleep(retry_delay)
                continue
            if not (resp.status_code == 404 or resp.status_code >= 500):
                break
            if retry_delay is None:
                break
            time.sleep(retry_delay)
        if resp.status_code >= 400:
            return None
        os_user_id = resp.json().get("user_id")
    except Exception:
        logger.warning("blade-os user_id 解析失败: user=%s", user_id, exc_info=True)
        return None
    if os_user_id is None:
        return None
    path = Path(_DEFAULT_USER_FILES_ROOT) / str(os_user_id)
    if not path.is_dir():
        logger.error(
            "用户文件目录不存在: %s — blade-os 服务地址已配置(%s)但共享目录未挂载，"
            "sandbox 将无法与文件管理器共享文件。请检查 box-deploy 是否挂载了 /opt/box/files。",
            path,
            base_url,
        )
        return None
    return path


def _resolve_user_home_host_path(session: Any | None) -> Path | None:
    """通过 session.user_id（不可伪造的 oauth sub）查询 blade-os 获取用户文件目录。"""
    if session is None or not getattr(session, "user_id", None):
        return None

    base_url = optional_service_url("os") or ""
    if not base_url:
        return None

    user_id = session.user_id
    now = time.monotonic()
    with _user_home_cache_lock:
        fail_until = _user_home_fail_cache.get(user_id)
        if fail_until is not None and now < fail_until:
            raise UserHomeUnavailableError(
                "用户文件目录尚未就绪，请稍后重试；已配置 Blade OS，"
                "不会降级到本地 UUID 目录"
            )

    service_token = os.environ.get("BLADE_OS_SERVICE_TOKEN", "").strip()
    result = _resolve_user_home_uncached(user_id, base_url, service_token)

    with _user_home_cache_lock:
        if result is None:
            _user_home_fail_cache[user_id] = now + _USER_HOME_FAIL_TTL
        else:
            # 成功后清掉可能残留的失败标记；正结果由 SessionManager 缓存。
            _user_home_fail_cache.pop(user_id, None)
    if result is None:
        raise UserHomeUnavailableError(
            "用户文件目录尚未就绪，请稍后重试；已配置 Blade OS，"
            "不会降级到本地 UUID 目录"
        )
    return result


class EngineRuntimeMixin:
    def set_sandbox_port_resolver(
        self, resolver: Callable[[str], Sequence[Any]]
    ) -> None:
        self._sandbox_port_resolver = resolver

    def _sandbox_port_bindings_resolver(
        self, user_id: str
    ) -> Callable[[], Sequence[Any]] | None:
        resolver = getattr(self, "_sandbox_port_resolver", None)
        return (lambda: resolver(user_id)) if resolver is not None else None

    def _browser_auth_for_session(self, session_id: str) -> dict[str, Any]:
        """组装沙箱内置浏览器使用的当前用户认证配置。

        cookie 名与路径必须和服务端识别它的那一处逐字一致，所以直接引用同一个定义，
        不在这里另抄一份。延迟 import 是为了不让 host 在模块加载期就依赖 server。
        """
        from blade_agent.server.api_key_middleware import (
            SDK_PAT_COOKIE_NAME,
            SDK_PAT_COOKIE_PATH,
        )

        if not session_id:
            return {}
        env = self._resolve_tool_env(session_id, None)
        token = str(env.get("BLADE_API_TOKEN") or "").strip()

        urls: list[str] = []
        api_url = str(env.get("BLADE_API_URL") or "").strip()
        if api_url:
            urls.append(api_url)
        public_api_url = public_service_url("agent") or ""
        if public_api_url:
            urls.append(public_api_url)
        access_host = self._resolve_session_access_host(session_id)
        request_origin = build_access_origin(access_host)
        if request_origin:
            urls.append(request_origin)

        return {
            "token": token,
            "cookie_name": SDK_PAT_COOKIE_NAME,
            "cookie_path": SDK_PAT_COOKIE_PATH,
            "urls": list(dict.fromkeys(urls)),
        }

    def remember_git_user_name(self, user_id: str, user_name: str | None) -> None:
        """Cache only a display name explicitly confirmed by authentication claims."""
        if not user_id or not isinstance(user_name, str) or not user_name.strip():
            return
        names = getattr(self, "_git_user_names", None)
        if names is None:
            names = self._git_user_names = {}
        names[user_id] = user_name.strip()

    def _resolve_git_user_name(self, user_id: str) -> str | None:
        names = getattr(self, "_git_user_names", None)
        return names.get(user_id) if isinstance(names, dict) else None

    def _ensure_user_home(self, user_id: str) -> Path:
        cached = self._session_manager.user_home_for_user(user_id)
        if cached is not None:
            return cached
        session = SimpleNamespace(user_id=user_id)
        user_home = self._resolve_user_home_host_path(session)
        if user_home is None:
            # Register the mounted HOME for tool path translation without caching
            # it as an authoritative Blade OS home in SessionManager.
            local_home = self._session_manager.local_user_home(user_id)
            local_home.mkdir(parents=True, exist_ok=True)
            register_user_home_path(local_home)
            return local_home
        self._session_manager.register_user_home(user_id, user_home)
        return user_home

    async def ensure_user_home_async(self, user_id: str) -> Path:
        """Resolve and cache a user's home without blocking the event loop."""
        return await asyncio.to_thread(self._ensure_user_home, user_id)

    def _home_volume_marker(self, user_id: str) -> Path:
        name = hashlib.sha256(user_id.encode("utf-8")).hexdigest()
        return self._workspace / ".sandbox-home-volumes" / name

    @contextmanager
    def _home_mount_guard(self, user_id: str) -> Iterator[None]:
        import fcntl

        lock_path = self._home_volume_marker(user_id).with_suffix(".lock")
        lock_path.parent.mkdir(parents=True, exist_ok=True)
        fd = os.open(lock_path, os.O_CREAT | os.O_RDWR, 0o600)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX)
            yield
        finally:
            fcntl.flock(fd, fcntl.LOCK_UN)
            os.close(fd)

    def _uses_home_volume(self, user_id: str) -> bool:
        if not self._home_volume_marker(user_id).is_file():
            return False
        if self._session_manager.user_home_for_user(user_id) is not None:
            raise SandboxCreateError(
                "沙盒 HOME 卷与已登记的用户主目录冲突，请先处理挂载来源"
            )
        return True

    def _preserve_home_volume(self, user_id: str) -> None:
        marker = self._home_volume_marker(user_id)
        with self._home_mount_guard(user_id):
            marker.touch(exist_ok=True)

    def _check_home_mount_policy(self, user_id: str, expected_volume: bool) -> None:
        if self._uses_home_volume(user_id) != expected_volume:
            raise SandboxCreateError(
                "用户主目录挂载方式已变化，请重新获取沙盒后重试"
            )

    def _build_user_sandbox_provider(
        self,
        user_id: str,
        *,
        root: Path,
        user_home: Path,
        port_bindings: Sequence[Any] | None = None,
        image: str | None = None,
    ) -> DockerSandboxProvider:
        using_volume = self._uses_home_volume(user_id)
        # Named-volume HOME needs a separate host workspace mount. Keep its
        # source below this user's home; root=user_home would mount users/.
        provider_root = (
            user_home / AGENT_WORKSPACE_DIR_NAME / _PLATFORM_SESSION_ID
            if using_volume
            else root
        )
        return DockerSandboxProvider(
            provider_root,
            skills_root=self._sandbox_skills_root,
            builtin_skills_source_root=self._sandbox_builtin_skills_root,
            image=image or self._config.sandbox_image,
            session_id=_PLATFORM_SESSION_ID,
            config=build_sandbox_config(
                self._config,
                limits=self._sandbox_limits,
                io_limits_provider=lambda: (
                    self._sandbox_io_limits_reader()
                    if getattr(self, "_sandbox_io_limits_reader", None) is not None
                    else self._sandbox_limits.io_limits
                ),
                network_env=getattr(
                    self._network_monitor,
                    "startup",
                    self._network_monitor.current,
                ),
            ),
            user_id=user_id,
            git_user_name=self._resolve_git_user_name(user_id),
            user_home_host_path=None if using_volume else user_home,
            home_mount_policy_check=lambda: self._check_home_mount_policy(
                user_id, using_volume
            ),
            home_mount_policy_guard=lambda: self._home_mount_guard(user_id),
            port_bindings=port_bindings,
            port_bindings_resolver=self._sandbox_port_bindings_resolver(user_id),
            port_lock_root=self._workspace,
            extra_app_mounts=_dev_extra_app_mounts(),
        )

    @asynccontextmanager
    async def user_sandbox_commands(
        self, user_id: str
    ) -> AsyncIterator[Callable[[str, str, float], Awaitable[ExecuteResult]]]:
        """Run platform-side commands in the user's sandbox over one connection.

        平台自己的仓库维护命令要在仓库真正所在的地方跑：服务端进程不该执行用户仓库
        的内容，而且沙盒里才和智能体看到同一套 `/root` 路径。一次准备或交接会连着发
        好几条命令，所以按批次共用一个 provider，用完断开。
        """
        user_home = await self.ensure_user_home_async(user_id)
        provider = self._build_user_sandbox_provider(
            user_id, root=user_home, user_home=user_home
        )

        async def execute(command: str, cwd: str, timeout: float) -> ExecuteResult:
            return await provider.execute_command(command, cwd=cwd, timeout=timeout)

        try:
            yield execute
        finally:
            await provider.disconnect()

    async def warmup_user_sandbox(
        self,
        user_id: str,
        *,
        sandbox_type: str = "default",
        source: str = "unknown",
        port_bindings: Sequence[Any] | None = None,
        force: bool = False,
    ) -> None:
        """Best-effort, singleflight user sandbox warmup with a short ready cache.

        ``force=True`` 跳过 ready-cache——调用方已经实测到当前状态是坏的（比如
        browserd 拒绝了现有 token），此时"10 分钟内 warmup 过就跳过"这个乐观
        假设不成立，必须真跑一次 ``_ensure_container`` 才能触发下游的 alive-check
        重新发布端口/token；singleflight 仍然生效，并发的 force 调用只跑一次。

        force 触发时立刻清掉旧的 ready-cache 条目，不等这次强制 warmup 跑完
        再决定：如果只在成功时刷新缓存、失败时保持原样，一次强制 warmup 失败
        后，条目还留着之前那次成功 warmup 算出的到期时间——同一个 key 上，
        其它非 force 的普通调用方（如 chat 发送）
        会在这段剩余时间里一直命中这条已经被证明过时的缓存直接返回、不重新
        触发探活，即使已经有证据证明现在的状态是坏的（Codex review 指出的
        真实问题）。提前清掉，成功了会在下面重新写回一个新的到期时间，失败
        了就保持"没有有效缓存"，让其它调用方能正常重试。
        """
        if not user_id:
            return
        now = time.monotonic()
        ready_until = getattr(self, "_sandbox_warmup_ready_until", None)
        if ready_until is None:
            ready_until = self._sandbox_warmup_ready_until = {}
        key = (user_id, sandbox_type)
        if not force and ready_until.get(key, 0.0) > now:
            logger.debug(
                "sandbox warmup ready-cache hit: user=%s source=%s", user_id, source
            )
            return
        if force:
            ready_until.pop(key, None)

        tasks = getattr(self, "_sandbox_warmup_tasks", None)
        if tasks is None:
            tasks = self._sandbox_warmup_tasks = {}
        force_tasks = getattr(self, "_sandbox_force_warmup_tasks", None)
        if force_tasks is None:
            force_tasks = self._sandbox_force_warmup_tasks = set()
        existing = tasks.get(key)
        if existing is not None:
            existing_is_forced = existing in force_tasks
            logger.debug(
                "sandbox warmup singleflight hit: user=%s source=%s", user_id, source
            )
            await existing
            if force and not existing_is_forced:
                # 普通 warmup 可能已经越过调用方要修复的探活步骤，不能把等待
                # 它结束误当成强制恢复已完成。清掉已结束的占位，再补跑一次 force；
                # 并发 force 调用仍会在递归入口合并到同一个新任务。
                if tasks.get(key) is existing:
                    tasks.pop(key, None)
                await self.warmup_user_sandbox(
                    user_id,
                    sandbox_type=sandbox_type,
                    source=source,
                    port_bindings=port_bindings,
                    force=True,
                )
            return

        async def _run() -> None:
            queued_at = time.monotonic()
            semaphore = getattr(self, "_sandbox_warmup_semaphore", None)
            if semaphore is None:
                semaphore = self._sandbox_warmup_semaphore = asyncio.Semaphore(
                    _SANDBOX_WARMUP_CONCURRENCY
                )
            async with semaphore:
                started = time.monotonic()
                queue_ms = (started - queued_at) * 1000
                user_home = await self.ensure_user_home_async(user_id)
                workspace = user_home / "智能助手工作空间" / ".warmup"
                workspace.mkdir(parents=True, exist_ok=True)
                provider = self._build_user_sandbox_provider(
                    user_id,
                    root=workspace,
                    user_home=user_home,
                    port_bindings=port_bindings,
                )
                try:
                    await provider._ensure_container(sandbox_type, force=force)
                    # Connection warmup must remain valid through the normal
                    # pre-chat idle window. Tool execution still performs its
                    # own strong ensure, so this only suppresses duplicate
                    # best-effort warmups from reconnect/chat fallbacks.
                    ready_until[key] = (
                        time.monotonic() + _SANDBOX_WARMUP_READY_TTL_SECONDS
                    )
                    logger.info(
                        "sandbox warmup ready: user=%s type=%s source=%s "
                        "queue_ms=%.1f run_ms=%.1f total_ms=%.1f",
                        user_id,
                        sandbox_type,
                        source,
                        queue_ms,
                        (time.monotonic() - started) * 1000,
                        (time.monotonic() - queued_at) * 1000,
                    )
                finally:
                    await provider.disconnect()

        task = asyncio.create_task(_run())
        tasks[key] = task
        if force:
            force_tasks.add(task)
        try:
            await task
        finally:
            force_tasks.discard(task)
            if tasks.get(key) is task:
                tasks.pop(key, None)

    def set_session_api_key_resolver(self, resolver: Any) -> None:
        self._session_api_key_resolver = resolver

    def _resolve_session_api_key(self, session_id: str) -> str | None:
        if self._session_api_key_resolver is None:
            return None
        try:
            return self._session_api_key_resolver(session_id)
        except Exception:
            logger.warning(
                "session api key resolver failed for session %s",
                session_id,
                exc_info=True,
            )
            return None

    def _get_session_llm(
        self,
        session_id: str,
        model: str | None = None,
    ) -> Any:
        from .sessions.image_assets import ImageAssetLLMClient, ImageAssetStore
        image_llm = ImageAssetLLMClient(
            self._llm, ImageAssetStore(self._session_manager.session_root(session_id)),
        )
        if model is None:
            model = self._session_manager.get_session_config(session_id).model
        if not self.resolve_model_config(model).gateway_mode:
            return image_llm
        if self._session_api_key_resolver is None:
            return image_llm
        from .llm.session_client import SessionScopedLLMClient

        api_key = self._resolve_session_api_key(session_id)
        if not api_key:
            raise RuntimeError(
                f"Gateway 模式下会话 {session_id} 的账号没有可用访问令牌，"
                "请先在设置页面生成访问令牌后重试"
            )
        return SessionScopedLLMClient(
            image_llm,
            api_key,
            user_id=self._resolve_session_user_id(session_id),
        )

    def _resolve_user_home_host_path(self, session: Any | None) -> Path | None:
        return _resolve_user_home_host_path(session)

    def _register_builtin_providers(self, runtime: Any) -> None:
        self._web_access_config = WebAccessConfig()
        self._tool_registry.register(
            BuiltinToolProvider(
                enable_html_render_tool=self._config.enable_html_render_tool,
                file_system=runtime if isinstance(runtime, FileSystem) else None,
            )
        )
        if isinstance(runtime, CommandRunner):
            self._tool_registry.register(
                WorkspaceToolProvider(
                    runtime,
                    self._session_manager,
                    workspace_leases=self._workspace_leases,
                    runtime_binding_resolver=lambda session_id: (
                        self._workspace_context_for_session(
                            session_id
                        ).lease_binding
                    ),
                )
            )
            self._tool_registry.register(
                BashToolProvider(
                    runtime,
                    on_bg_complete=self._on_background_task_completed,
                    env_resolver=self._resolve_tool_env,
                    result_enricher=self._mcp_app_resources.enrich_bash_result,
                )
            )
        if isinstance(runtime, FileSystem):
            self._tool_registry.register(
                FileToolProvider(
                    runtime,
                    tool_result_image_mode=self._config.tool_result_image_mode,
                    command_runner=runtime
                    if isinstance(runtime, CommandRunner)
                    else None,
                ),
            )
        if isinstance(runtime, SkillRunner):
            # planning 模式专用的只读技能工具；executing 等模式由 ToolFilter 排除。
            # SkillUseService 在 Engine.__init__ 稍后创建，这里延迟解析。
            self._tool_registry.register(
                SkillReadToolProvider(lambda: self._skill_use_service)
            )
        self._tool_registry.register(
            ForkToolProvider(
                self._spawn_fork_agent,
                tool_registry=self._tool_registry,
                get_plan_tracker=self._get_plan_tracker,
            )
        )
        # 工作流:主智能体前台跑已安装工作流(子智能体看不到,见 fork._child_registry_scope)
        self._tool_registry.register(
            WorkflowToolProvider(self._resources.run_workflow, self._resources.list_workflows)
        )
        # 联网检索的两个工具由运行时配置决定有没有，见 apply_web_access_config()。

    def apply_web_access_config(self, config: WebAccessConfig) -> None:
        """按运行时配置增删联网检索工具。

        没配就不注册：与其给智能体一个调用必然失败的工具，不如让它从
        工具列表里就知道这个环境没有联网检索，据此改用别的办法。
        工具列表每轮从注册表现读，所以改完下一轮对话即生效。

        provider 拿的是读配置的函数，所以只在"有没有"变化时才动注册表；
        换密钥、改代理不必重建 provider，正在跑的那一轮下次调用就用新值——
        一次运行会把 provider 复制进自己的工具表，重建对它是不生效的。
        """
        normalized = config.normalized()
        previous = getattr(self, "_web_access_config", None)
        if normalized == previous:
            return
        self._web_access_config = normalized
        if previous is not None and previous.enabled == normalized.enabled:
            logger.info("web access config updated")
            return
        self._tool_registry.unregister(SearchToolProvider.name)
        self._tool_registry.unregister(WebFetchProvider.name)
        if normalized.enabled:

            def get_config() -> WebAccessConfig:
                return self._web_access_config

            self._tool_registry.register(SearchToolProvider(get_config))
            self._tool_registry.register(WebFetchProvider(get_config))
        logger.info(
            "web access tools %s", "enabled" if normalized.enabled else "disabled"
        )

    @property
    def web_access_enabled(self) -> bool:
        return getattr(self, "_web_access_config", WebAccessConfig()).enabled

    def _create_sandbox_provider(
        self,
        *,
        root: Path | None = None,
        session_id: str = "",
    ) -> SandboxProvider | None:
        session = self._session_manager.index.get(session_id) if session_id else None

        daemon_provider = self._try_create_daemon_provider(session, session_id)
        if daemon_provider is not None:
            return daemon_provider

        sandbox_ports = (
            [
                (int(port["host_port"]), int(port["container_port"]))
                for port in self._session_manager.read_user_sandbox_ports(session_id)
            ]
            if session_id
            else []
        )
        user_home_host_path = None
        if session is not None and session.user_id:
            user_home_host_path = self._ensure_user_home(session.user_id)
        # 注册 user_home 后重新计算 workspace，确保使用「智能助手工作空间/{session_id}」
        effective_root = (
            self._session_manager.sandbox_workspace_for_session(session_id)
            if session_id
            else root or self._workspace
        )
        using_volume = bool(
            session is not None
            and session.user_id
            and self._uses_home_volume(session.user_id)
        )
        return DockerSandboxProvider(
            effective_root,
            bg_logs_dir=self._session_manager.bg_logs_dir(session_id)
            if session_id
            else None,
            skills_root=self._sandbox_skills_root,
            builtin_skills_source_root=self._sandbox_builtin_skills_root,
            image=self._config.sandbox_image,
            event_handler=self._event_handler,
            session_id=session_id,
            config=build_sandbox_config(
                self._config,
                limits=self._sandbox_limits,
                io_limits_provider=lambda: (
                    self._sandbox_io_limits_reader()
                    if getattr(self, "_sandbox_io_limits_reader", None) is not None
                    else self._sandbox_limits.io_limits
                ),
                network_env=getattr(
                    self._network_monitor,
                    "startup",
                    self._network_monitor.current,
                ),
            ),
            user_id=session.user_id if session is not None else None,
            git_user_name=(
                self._resolve_git_user_name(session.user_id)
                if session is not None and session.user_id
                else None
            ),
            is_persistent=True,
            port_bindings=sandbox_ports,
            port_bindings_resolver=(
                self._sandbox_port_bindings_resolver(session.user_id)
                if session is not None and session.user_id else None
            ),
            port_lock_root=self._workspace,
            user_home_host_path=(
                None
                if using_volume
                else user_home_host_path
            ),
            home_mount_policy_check=(
                lambda: self._check_home_mount_policy(session.user_id, using_volume)
                if session is not None and session.user_id
                else None
            ),
            home_mount_policy_guard=(
                lambda: self._home_mount_guard(session.user_id)
                if session is not None and session.user_id
                else None
            ),
            browser_auth_resolver=lambda: self._browser_auth_for_session(session_id),
            extra_app_mounts=_dev_extra_app_mounts(),
            session_version_recorder=lambda version: self._session_manager.index.update_sandbox_version(
                session_id, version
            ),
        )

    def create_temporary_sandbox_provider(self, root: Path, session_id: str) -> DockerSandboxProvider:
        """Create a clean, non-persistent provider for one bounded background run."""
        return DockerSandboxProvider(
            Path(root),
            skills_root=self._sandbox_skills_root,
            builtin_skills_source_root=self._sandbox_builtin_skills_root,
            image=self._config.sandbox_image,
            event_handler=self._event_handler,
            session_id=session_id,
            config=build_sandbox_config(
                self._config,
                limits=self._sandbox_limits,
                io_limits_provider=lambda: (
                    self._sandbox_io_limits_reader()
                    if getattr(self, "_sandbox_io_limits_reader", None) is not None
                    else self._sandbox_limits.io_limits
                ),
                network_env=getattr(self._network_monitor, "startup", self._network_monitor.current),
            ),
            is_persistent=False,
            # The provider's normal workspace mount exposes the prepared batch;
            # do not add an extra mount here because fallback deployments mount
            # the workspace parent and Docker rejects overlapping sources.
            extra_app_mounts=None,
        )

    def _try_create_daemon_provider(self, session: Any, session_id: str) -> SandboxProvider | None:
        """按 session_runtime 表的绑定记录创建 DaemonSandboxProvider。"""
        daemon_registry = getattr(self, "_daemon_registry", None)
        session_runtime_index = getattr(self, "_session_runtime_index", None)
        if daemon_registry is None or session_runtime_index is None:
            return None

        binding = session_runtime_index.get_including_closed(session_id)
        if binding is None or not is_daemon_backed(binding.runtime_type):
            return None
        if binding.runtime_state != "active":
            raise RuntimeError("会话正在关闭或已删除")

        daemon_id = binding.daemon_id
        if not daemon_id:
            return None

        from blade_agent.server.daemon_registry import DaemonOfflineError

        conn = daemon_registry.get(daemon_id)
        if conn is None:
            raise DaemonOfflineError(daemon_id)
        user_home = (getattr(conn, "user_home", None) or "").strip()
        if not user_home:
            raise RuntimeError("daemon 未报告用户 Home 路径")

        # Session/Project 的 workspace_path 是工作目录唯一真相。blade_home 只记录
        # daemon 初始化落点，不能覆盖顶级 CD 或加入 Project 后的新路径。
        workspace_path = self._session_manager.workspace_display_path(session_id)
        if not workspace_path:
            logger.warning("daemon session has no workspace_path: session=%s", session_id)
            return None

        from .paths import register_daemon_session_path
        register_daemon_session_path(session_id, workspace_path)

        logger.info(
            "using daemon provider: session=%s daemon=%s workspace=%s",
            session_id, daemon_id, workspace_path,
        )
        return DaemonSandboxProvider(
            daemon_registry=daemon_registry,
            daemon_id=daemon_id,
            workspace_path=workspace_path,
            session_id=session_id,
            user_home=user_home,
            api_url=conn.api_url,
            runtime_generation=binding.runtime_generation,
            generation_is_current=lambda: (
                (current := session_runtime_index.get(session_id)) is not None
                and current.runtime_generation == binding.runtime_generation
            ),
        )

    async def _spawn_fork_agent(self, request: ForkRequest) -> ToolResult:
        return await spawn_fork_agent(
            request=request,
            session_manager=self._session_manager,
            skill_registry=self._skill_registry,
            builtin_skills=self._prompt_builtin_skills_for_session(
                request.context.session_id
            ),
            solution_registry=self._solution_registry,
            session_solution_resolver=self.get_session_solution,
            prompt_builder=self._prompt_builder,
            llm=self._get_session_llm(request.context.session_id),
            event_handler=self._event_handler,
            tracing_provider=self._tracing_provider,
            memory_store=self._memory_store,
            on_entry=lambda loop_name, entry: (
                request.context.persist_entry(loop_name, entry)
                if request.context.persist_entry is not None
                else self._record_fork_entry(
                    request.context.session_id,
                    loop_name,
                    entry,
                )
            ),
            on_child_pause=self._set_fork_pause_state,
            session_access_host_resolver=self._resolve_session_access_host,
            tool_registry_token=self._resolve_session_registry_token(
                request.context.session_id
            ),
            user_profile_provider=self._user_profile_provider,
            user_profile_subject_resolver=self._resolve_user_profile_subject,
            instruction_runtime_resolver=self._instruction_runtime_for_session,
            sandbox_agents_md_resolver=getattr(
                self._execution_runtime,
                "sandbox_agents_md_for_session",
                None,
            ),
            # 会话级 hook 同样约束子智能体(fork:Agent 与工作流步骤都走这里)
            hook_runner_resolver=self._resources.hook_runner_for,
            group_instruction_resolver=self._group_instruction_for_session,
            plugin_mcp_capabilities_resolver=self.render_session_plugin_mcp_capabilities,
            plugin_skill_names_resolver=self._resources.plugin_skill_names,
            pending_plugin_config_resolver=self._resources.pending_plugin_config,
        )

    def _event_handler_for_session(self, session_id: str) -> EventHandler | None:
        return self._session_event_handlers.get(session_id, self._event_handler)

    def has_running_chat(self, session_id: str) -> bool:
        """Return whether the orchestrator currently owns an active chat task."""
        task = self._chat_orchestrator.running_tasks.get(session_id)
        return task is not None and not task.done()

    def running_chat_session_ids(self) -> set[str]:
        """Return active chat owners without touching the session index."""
        return self._chat_orchestrator.running_session_ids()

    def _has_running_chat(self, session_id: str) -> bool:
        return self.has_running_chat(session_id)

    def _on_background_task_completed(
        self, session_id: str, status: dict[str, Any]
    ) -> None:
        del status  # the authoritative list comes from the registry, not the callback
        if self.get_session(session_id) is None:
            return
        if self._has_running_chat(session_id):
            return
        existing = self._background_wakeup_tasks.get(session_id)
        if existing is not None and not existing.done():
            return

        async def _wake() -> None:
            try:
                if self.get_session(session_id) is None or self._has_running_chat(
                    session_id
                ):
                    return
                manager = self._get_bg_manager(session_id)
                if manager is None:
                    return
                # Claim the notifications here so the loop does not also
                # deliver them. One completion, one message.
                # A missing process is not a new result (for example after
                # sandbox sleep). Cancellation must not restart work either.
                # Keep these notices available to the next active loop.
                pending = [
                    task for task in manager.take_agent_notifications()
                    if task.get("status") in WAKE_STATUSES
                ]
                if not pending:
                    # The original chat may have kept this runtime because a
                    # task was still running. No new chat will finalize it now.
                    with self._chat_operation(session_id):
                        await self.release_session_runtime_after_chat(session_id)
                    return
                claimed = [
                    task_id
                    for task in pending
                    if (task_id := str(task.get("id") or task.get("task_id") or "").strip())
                ]
                # Claim BEFORE starting the chat. The agent loop takes pending
                # notifications at the top of the turn, so marking afterwards
                # let it deliver the very same tasks a second time — one
                # completion produced both this wake prompt and a reminder.
                for task_id in claimed:
                    manager.mark_notified(task_id)
                try:
                    await self.chat(
                        session_id,
                        self._background_wake_prompt(pending),
                        event_handler=self._event_handler_for_session(session_id),
                        start_reason="background-completion",
                    )
                except BaseException:
                    # The prompt never made it into the history, so un-claim and
                    # let the next turn deliver it rather than losing it.
                    for task_id in claimed:
                        manager.unmark_notified(task_id)
                    raise
                pending_title = self.take_pending_session_title(session_id)
                pending_memory = self.take_pending_memory_extraction(session_id)
                await self.finalize_pending_session_title(session_id, pending_title)
                await self.finalize_pending_memory_extraction(
                    session_id, pending_memory
                )
            except RuntimeError as exc:
                if "already running" not in str(exc):
                    logger.exception(
                        "Failed to resume chat after background completion for session %s",
                        session_id,
                    )
            except Exception:
                logger.exception(
                    "Failed to resume chat after background completion for session %s",
                    session_id,
                )

        task = asyncio.create_task(_wake(), name=f"bg-wakeup:{session_id}")
        self._background_wakeup_tasks[session_id] = task

        def _cleanup(done_task: asyncio.Task[None]) -> None:
            if self._background_wakeup_tasks.get(session_id) is done_task:
                self._background_wakeup_tasks.pop(session_id, None)

        task.add_done_callback(_cleanup)
