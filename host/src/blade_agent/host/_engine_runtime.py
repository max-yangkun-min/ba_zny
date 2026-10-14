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
from .sessions import is_daemon_backed
from .paths import register_user_home_path

from ._engine_helpers import _find_session_skill
from .skills.use_service import SkillUseError
from .orchestrator.port_context import build_access_origin
from .service_endpoints import optional_service_url, public_service_url
from .sandbox import SandboxCreateError, SandboxProvider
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
    """Use an OAuth subject to resolve the authoritative Blade OS user home."""
    if session is None or not getattr(session, "user_id", None):
        return None

    from .sessions.anonymous import anonymous_session_id

    if anonymous_session_id(session.user_id):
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
    def set_sandbox_subject_resolver(
        self, resolver: Callable[[str], str | None]
    ) -> None:
        """Resolve a BA-local user ID to the verified OAuth subject used by BSS."""
        self._sandbox_subject_resolver = resolver
        self._sandbox_subjects: dict[str, str] = {}

    def _sandbox_subject_for_user(self, user_id: str) -> str:
        from .sessions.anonymous import anonymous_session_id

        if anonymous_session_id(user_id):
            # Anonymous sessions intentionally have no OAuthAccount row. Their
            # synthetic resource identity is also their isolated BSS identity.
            return user_id
        subjects = getattr(self, "_sandbox_subjects", None)
        if subjects is None:
            subjects = self._sandbox_subjects = {}
        subject = subjects.get(user_id)
        if subject is not None:
            return subject
        resolver = getattr(self, "_sandbox_subject_resolver", None)
        subject = resolver(user_id) if resolver is not None else None
        if not subject:
            raise UserHomeUnavailableError(
                "用户身份缺少 OAuth 绑定，无法使用云电脑"
            )
        subjects[user_id] = subject
        return subject

    def set_sandbox_port_resolver(
        self, resolver: Callable[[str], Sequence[Any]], *, releaser: Callable[[str], int] | None = None
    ) -> None:
        self._sandbox_port_resolver = resolver
        self._sandbox_port_releaser = releaser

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
        from .sessions.anonymous import anonymous_session_id

        is_anonymous = anonymous_session_id(user_id) is not None
        session = SimpleNamespace(user_id=user_id)
        user_home = self._resolve_user_home_host_path(session)
        if user_home is None:
            if optional_service_url("sandbox") and not is_anonymous:
                raise UserHomeUnavailableError(
                    "用户云电脑需要 Blade OS 用户目录，但 BLADE_SERVICE_OS_URL 未配置"
                )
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

    def _build_sandbox_service_provider(
        self, user_id: str, *, image: str | None = None,
        session_id: str = "",
    ) -> SandboxProvider:
        """按配置连接 BSS；每个 provider 持有自己的 gRPC client。"""
        from .sandbox._blade_sandbox_client import BladeSandboxGrpcClient
        from .sandbox.sandbox_service_provider import SandboxServiceProvider

        target = optional_service_url("sandbox")
        if not target:
            raise SandboxCreateError(
                "用户云电脑必须使用 BSS，但 BLADE_SERVICE_SANDBOX_URL 未配置"
            )
        token = os.environ.get("BLADE_SANDBOX_SERVICE_TOKEN", "").strip()
        if not token:
            raise SandboxCreateError(
                "用户云电脑必须使用 BSS，但 BLADE_SANDBOX_SERVICE_TOKEN 未配置"
            )
        from .sessions.anonymous import anonymous_session_id

        if not optional_service_url("os") and not anonymous_session_id(user_id):
            raise UserHomeUnavailableError(
                "用户云电脑需要 Blade OS 用户目录，但 BLADE_SERVICE_OS_URL 未配置"
            )
        sandbox_user_id = self._sandbox_subject_for_user(user_id)
        client = BladeSandboxGrpcClient(target, token)
        # image_tag 留空时 blade-sandbox 自己按 run/config.yaml 的 default_image_tag
        # 兜底（internal/lifecycle/manager.go）——这里不能塞 self._config.sandbox_image，
        # 那是本机 DockerSandboxProvider 用的镜像配置，跟远端 blade-sandbox 主机上
        # 实际有哪些镜像毫无关系，塞进去只会让远端拿一个它本地没有的 tag 去建容器。
        return SandboxServiceProvider(
            client, user_id=user_id,
            sandbox_user_id=sandbox_user_id,
            port_bindings_resolver=self._sandbox_port_bindings_resolver(user_id),
            image_tag=image or "",
            session_id=session_id,
            user_home_host_path=(
                self._session_manager.user_home_for_user(user_id)
                if session_id else None
            ),
            workspace_root=(
                self._session_manager.sandbox_workspace_for_session(session_id)
                if session_id else None
            ),
            workspace_path=(
                self._session_manager.workspace_display_path(session_id)
                if session_id else ""
            ),
            session_skill_root=(
                self._session_manager.sandbox_skill_root(session_id)
                if session_id else None
            ),
            service_publish_lock_path=self._workspace / ".bss-global-asset-publish.lock",
        )

    def _build_user_sandbox_provider(
        self,
        user_id: str,
        *,
        root: Path,
        user_home: Path,
        port_bindings: Sequence[Any] | None = None,
        image: str | None = None,
    ) -> SandboxProvider:
        """Build the only provider allowed to access a user's cloud computer."""
        return self._build_sandbox_service_provider(user_id, image=image)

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
        from .sessions.anonymous import AnonymousSessionStore, anonymous_session_id

        user_id = self._resolve_session_user_id(session_id)
        anonymous_id = anonymous_session_id(user_id)
        if anonymous_id:
            user_id = AnonymousSessionStore(self._workspace / ".sessions.db").creator(anonymous_id)
        return SessionScopedLLMClient(
            image_llm,
            api_key,
            user_id=user_id,
        )

    def _resolve_user_home_host_path(self, session: Any | None) -> Path | None:
        if session is None or not getattr(session, "user_id", None):
            return None
        from .sessions.anonymous import anonymous_session_id

        if anonymous_session_id(session.user_id):
            return None
        if not optional_service_url("os"):
            if optional_service_url("sandbox"):
                raise UserHomeUnavailableError(
                    "用户云电脑需要 Blade OS 用户目录，但 BLADE_SERVICE_OS_URL 未配置"
                )
            return None
        subject = self._sandbox_subject_for_user(session.user_id)
        return _resolve_user_home_host_path(SimpleNamespace(user_id=subject))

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
                    env_resolver=self._resolve_tool_env,
                )
            )
            self._tool_registry.register(
                BashToolProvider(
                    runtime,
                    on_bg_complete=self._on_background_task_completed,
                    env_resolver=self._resolve_tool_env,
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
                    env_resolver=self._resolve_tool_env,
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
        # 固定流程:主智能体前台跑某个 skill 的 flows/*.yaml(子智能体看不到,见 fork._child_registry_scope)
        self._tool_registry.register(WorkflowToolProvider())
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

        # Operations analytics uses a BSS-owned, task-scoped sandbox container.
        # BSS removes the container after the validated job; BA never talks to Docker.
        from .operations_analytics.runtime import temporary_workspace

        temporary_root = temporary_workspace(self._session_manager, session_id, session)
        if temporary_root is not None:
            return self.create_temporary_sandbox_provider(
                temporary_root, session_id, user_id=session.user_id
            )

        if session is None or not session.user_id:
            raise SandboxCreateError(
                "用户沙盒必须由 BSS 提供，但本次调用缺少 session/user_id "
                f"(session_id={session_id!r})"
            )
        return self._build_sandbox_service_provider(
            session.user_id, session_id=session_id
        )

    def create_temporary_sandbox_provider(
        self, root: Path, session_id: str, *, user_id: str | None = None
    ) -> SandboxProvider:
        """Create a task-scoped BSS sandbox rooted in the analyst's shared user home."""
        from .sandbox._blade_sandbox_client import BladeSandboxGrpcClient
        from .sandbox.sandbox_service_provider import SandboxServiceProvider

        session = self._session_manager.index.get(session_id) if session_id else None
        user_id = user_id or (getattr(session, "user_id", None) if session is not None else None)
        if not user_id:
            raise SandboxCreateError("BSS 临时沙盒缺少已认证用户身份")
        home = self._session_manager.user_home_for_user(user_id)
        if home is None:
            home = self._ensure_user_home(user_id)
        home = Path(home).resolve()
        root = Path(root).resolve()
        try:
            relative = root.relative_to(home)
        except ValueError as exc:
            raise SandboxCreateError("BSS 临时沙盒工作目录必须位于 OS 用户目录内") from exc
        if not relative.parts or any(part in {".", ".."} for part in relative.parts):
            raise SandboxCreateError("BSS 临时沙盒工作目录无效")
        target = optional_service_url("sandbox")
        token = os.environ.get("BLADE_SANDBOX_SERVICE_TOKEN", "").strip()
        if not target or not token:
            raise SandboxCreateError("运营分析需要配置 BSS 地址和服务凭据")
        sandbox_user_id = self._sandbox_subject_for_user(user_id)
        task_type = "temporary-" + hashlib.sha256(session_id.encode("utf-8")).hexdigest()[:24]
        client = BladeSandboxGrpcClient(target, token)
        return SandboxServiceProvider(
            client,
            user_id=user_id,
            sandbox_user_id=sandbox_user_id,
            image_tag="",
            sandbox_type=task_type,
            temporary_task_id=session_id,
            session_id=session_id,
            user_home_host_path=home,
            workspace_root=root,
            workspace_path="/root/" + relative.as_posix(),
            session_skill_root=(
                self._session_manager.sandbox_skill_root(session_id)
                if session is not None else None
            ),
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

    async def _resolve_flow_skill_dir(
        self, session_id: str, skill_id: str
    ) -> tuple[Path, str] | None:
        """固定流程用:定位技能目录(宿主路径 + 沙盒里的路径)。

        会话技能根 → 内置技能 → 按需从 Hub 拉一次(installed_only:未安装/无权访问即 None)。
        """
        root = self._session_manager.sandbox_skill_root(session_id)

        def _locate() -> Any | None:
            meta = _find_session_skill(self._skill_registry, root, skill_id)
            if meta is not None:
                return meta
            # 与 child-spec 同一份会话可用的内置技能:起跑前认的,派步骤时也认
            return next(
                (m for m in self._builtin_skills_for_session(session_id) if skill_id in m.aliases()),
                None,
            )

        meta = await asyncio.to_thread(_locate)
        if meta is None:
            try:
                await self._skill_use_service.use_hub_skill(session_id, skill_id)
            except SkillUseError:
                return None
            meta = await asyncio.to_thread(_locate)
            if meta is None:
                return None
        def _paths() -> tuple[Path, str] | None:
            # 规范路径:load_flow 逐级不跟链接,事后换进来的软链读不出去。resolve 会逐级
            # 访问文件系统,放在线程里做,慢存储上也不卡事件循环。
            host_dir = (
                Path(meta.source_dir) if meta.source_dir else Path(meta.md_path).parent
            ).resolve()
            if getattr(meta, "source_kind", "host") == "container":
                # 内置技能:md_path 已经是容器内路径
                return host_dir, str(Path(meta.md_path).parent)
            state_root = self._session_manager.runtime_state_dir(session_id)
            try:
                rel = host_dir.relative_to(state_root.resolve())
            except ValueError:
                return None  # 不在会话运行时目录下的技能没有沙盒里的对应路径
            return host_dir, str(
                self._session_manager.runtime_state_display_path(session_id) / rel
            )

        return await asyncio.to_thread(_paths)

    async def _spawn_fork_agent(self, request: ForkRequest) -> ToolResult:
        # This provider retains the tool schema for RunSpec. The runner executes
        # child tools itself; a platform callback must not start a second loop.
        raise RuntimeError("Child agent execution belongs to the runner")

    def _event_handler_for_session(self, session_id: str) -> EventHandler | None:
        return self._session_event_handlers.get(session_id, self._event_handler)

    async def has_running_chat(self, session_id: str) -> bool:
        return (await self.runner.state(session_id)).running

    async def running_chat_session_ids(self) -> set[str]:
        sessions = await asyncio.to_thread(self._session_manager.index.list_all)
        # Inventory pages use the durable consumer projection in one DB read.
        # Control actions still read the target session's authoritative log.
        return {session.id for session in sessions if session.status == "running"}

    def _has_running_chat(self, session_id: str) -> bool:
        # Synchronous business-policy reads may use the durable consumer's
        # projection, never a worker-local observer task.
        session = self._session_manager.index.get(session_id)
        return session is not None and session.status == "running"

    def _on_background_task_completed(self, session_id: str, status: dict[str, Any]) -> None:
        # The runner scans durable background notifications and owns wakeups.
        # Retain the callback boundary for native/platform command providers.
        pass
