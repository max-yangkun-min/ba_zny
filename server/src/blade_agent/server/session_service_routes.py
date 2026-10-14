"""Session-to-Blade-Agent service routing for direct multi-instance deployments."""

from __future__ import annotations

import asyncio
import logging
import os
import re
import threading
import time
from collections.abc import Callable, Collection
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlparse

import sqlalchemy as sa
from sqlalchemy.orm import Session, sessionmaker

from blade_agent.host import db
from blade_agent.host.worker_roles import prepare_once
from blade_agent.host.db_models import (
    AgentBoardTaskRun as AgentBoardTaskRunRow,
)
from blade_agent.host.db_models import (
    SessionRow,
    SessionRuntimeRow,
    SessionServiceRoute,
)
from blade_agent.host.agent_board.models import NONTERMINAL_TASK_RUN_STATES
from blade_agent.host.sessions import SessionStatus

logger = logging.getLogger(__name__)

_SESSION_PATH_RES = (
    re.compile(r"^/api/sessions/([^/?#]+)(?:/|$)"),
    re.compile(r"^/api/browser-extension/sessions/([^/?#]+)(?:/|$)"),
)


@dataclass(frozen=True, slots=True)
class SessionRouteTarget:
    session_id: str
    service_url: str


def current_service_url_from_env() -> str | None:
    """Return this BA service URL from env, or None when routing is disabled."""

    explicit = os.environ.get("BLADE_AGENT_SERVICE_URL", "").strip()
    if explicit:
        return _normalize_service_url(explicit)
    return None


def extract_session_id_from_path(path: str) -> str | None:
    for pattern in _SESSION_PATH_RES:
        match = pattern.match(path)
        if match is None:
            continue
        session_id = match.group(1).strip()
        return session_id or None
    return None


#: 正向归属的缓存时长。归属在运行期间稳定；容器拓扑迁移在启动恢复前完成，
#: 各 worker 完成启动准备时清空本进程缓存。TTL 仍为外部维护操作的兜底上限。
#: 300 秒挡掉约 99% 的查询，再长收益递减。
_ROUTE_CACHE_TTL_SECONDS = 300.0
#: 条目只有两个短字符串。线上会话总数 4725 且还在涨，靠 TTL 不足以封顶，
#: 所以同时压容量。
_ROUTE_CACHE_MAX_ENTRIES = 10_000


class _RouteCache:
    """``session_id -> service_url`` 的进程内缓存。**只缓存查到的结果。**

    查不到不写缓存：``None`` 里混着「路由启用前的老会话」「daemon 会话」这类
    永久没有归属的，也混着「行还没写进去」。后者一旦被缓存，这个 worker 会一直
    认为该会话归自己管，请求落在错的 worker 上、会话状态分裂，而且只能靠重启
    进程恢复。反向结果在真实流量里本来就极少（实测 15 分钟 22538 次会话请求
    全部命中有归属行的会话），省下来的那点查询不值这个风险。

    进程内即可：缓存的是运行期间稳定的映射，8 个 worker 各自得出同一个答案，不需要
    跨进程协调。反过来说，将来若要做写入侧失效，``threading.Lock`` 跨进程无效，
    那时得另想办法。
    """

    def __init__(
        self,
        *,
        ttl_seconds: float = _ROUTE_CACHE_TTL_SECONDS,
        max_entries: int = _ROUTE_CACHE_MAX_ENTRIES,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._ttl = ttl_seconds
        self._max_entries = max_entries
        self._clock = clock
        self._entries: dict[str, tuple[float, SessionRouteTarget]] = {}
        self._lock = threading.Lock()
        self.hits = 0
        self.misses = 0

    @property
    def enabled(self) -> bool:
        return self._ttl > 0 and self._max_entries > 0

    def get(self, session_id: str) -> SessionRouteTarget | None:
        if not self.enabled:
            return None
        now = self._clock()
        with self._lock:
            entry = self._entries.get(session_id)
            if entry is None or now >= entry[0]:
                self.misses += 1
                return None
            self.hits += 1
            return entry[1]

    def put(self, session_id: str, target: SessionRouteTarget) -> None:
        if not self.enabled:
            return
        with self._lock:
            self._entries[session_id] = (self._clock() + self._ttl, target)
            self._prune_locked()

    def _prune_locked(self) -> None:
        now = self._clock()
        for key in [k for k, (expires, _) in self._entries.items() if expires <= now]:
            del self._entries[key]
        if len(self._entries) <= self._max_entries:
            return
        oldest = sorted(self._entries.items(), key=lambda item: item[1][0])
        for key, _ in oldest[: len(self._entries) - self._max_entries]:
            del self._entries[key]

    def clear(self) -> None:
        with self._lock:
            self._entries.clear()


class SessionServiceRouteStore:
    def __init__(
        self, db_path: str | Path, *, cache: _RouteCache | None = None
    ) -> None:
        self._sessionmaker: sessionmaker[Session] = db.get_sessionmaker(db_path)
        self.cache = cache if cache is not None else _RouteCache()

    def prepare_container_routes(self, workspace: Path) -> None:
        """Reconcile entrypoint-owned loopback routes before serving requests."""
        # These two values are exported by the container entrypoint. Direct
        # multi-instance deployments do not declare this container topology.
        port = os.environ.get("BLADE_AGENT_INTERNAL_PORT")
        workers = os.environ.get("BLADE_AGENT_PYTHON_WORKERS")
        if port is None or workers is None:
            return
        active_urls = tuple(
            f"http://127.0.0.1:{int(port) + 2 * i}" for i in range(int(workers))
        )

        def reconcile() -> None:
            changed = self.reconcile_container_routes(active_urls)
            logger.info("startup session route reconciliation: migrated=%d", changed)

        prepare_once(
            workspace_root=workspace,
            key="session-service-routes",
            prepare=reconcile,
            fingerprint_of=lambda: ",".join(active_urls),
        )
        # No worker may retain a pre-reconciliation lookup in its own cache.
        self.cache.clear()

    def reconcile_container_routes(self, active_urls: Collection[str]) -> int:
        """Move retired container HTTP owners to the primary HTTP worker.

        Only canonical loopback URLs emitted by entrypoint are eligible.
        External owners and missing routes retain their existing meaning.
        Run during startup, with a single preparing worker, before recovery.
        """
        active = tuple(_normalize_service_url(url) for url in active_urls)
        if not active:
            raise ValueError("container topology has no HTTP workers")
        with self._sessionmaker() as session:
            urls = session.scalars(
                sa.select(SessionServiceRoute.service_url)
                .distinct()
                .where(SessionServiceRoute.service_url.startswith("http://127.0.0.1:"))
            ).all()
            retired = [
                url
                for url in urls
                if url not in active
                and re.fullmatch(r"http://127\.0\.0\.1:[0-9]+", url)
            ]
            if not retired:
                return 0
            result = session.execute(
                sa.update(SessionServiceRoute)
                .where(SessionServiceRoute.service_url.in_(retired))
                .values(
                    service_url=active[0],
                    updated_at=datetime.now(timezone.utc).isoformat(),
                )
            )
            session.commit()
        self.cache.clear()
        return db.rowcount(result)

    def bind(self, session_id: str, service_url: str) -> None:
        service_url = _normalize_service_url(service_url)
        now = datetime.now(timezone.utc).isoformat()
        with self._sessionmaker() as session:
            insert = db.dialect_insert(session)(SessionServiceRoute).values(
                session_id=session_id,
                service_url=service_url,
                created_at=now,
                updated_at=now,
            )
            stmt = insert.on_conflict_do_update(
                index_elements=["session_id"],
                set_={"service_url": service_url, "updated_at": now},
            )
            session.execute(stmt)
            session.commit()
        # 本进程刚写的值，直接填进缓存：省掉紧随其后的那次查询，也让「创建后
        # 立刻被访问」不必等一个往返。upsert 改了值的情况同样覆盖到。
        self.cache.put(
            session_id,
            SessionRouteTarget(session_id=session_id, service_url=service_url),
        )

    def target_for_session(self, session_id: str) -> SessionRouteTarget | None:
        """返回该会话的归属服务，查不到返回 ``None``。

        这个方法挂在路由中间件上，每个 ``/api/sessions/*`` 请求都要走一次。
        直连 PG 时实测 p50 **1.67ms**（裸 SQL 只要 0.18ms，差的九倍是每次新建
        SQLAlchemy Session 加连接池 checkout），而且是同步调用、跑在事件循环上
        （#2785）。运行期间归属稳定，所以查到的结果可以直接缓存。
        """
        cached = self.cache.get(session_id)
        if cached is not None:
            return cached
        with self._sessionmaker() as session:
            row = session.get(SessionServiceRoute, session_id)
            if row is None:
                return None
            target = SessionRouteTarget(
                session_id=str(row.session_id),
                service_url=str(row.service_url),
            )
        self.cache.put(session_id, target)
        return target

    async def target_for_session_async(
        self, session_id: str
    ) -> SessionRouteTarget | None:
        """``target_for_session`` 的 async 版：查库那一下不压在事件循环上。

        **命中缓存时不进线程池。** 缓存命中是一次 dict 取值，为它换一次线程
        往返反而更慢，还白白多一次事件循环唤醒——而真实流量里绝大多数请求都
        命中（#2787）。只有未命中时才把整个同步方法丢进线程，那一下是新建
        SQLAlchemy Session + 连接池 checkout，直连 PG 实测 p50 1.67ms。

        ``async def`` 里一律用这个方法。同步上下文（FastAPI 的同步 ``def``
        路由、已经跑在线程池里的代码、启动期脚本）才用 ``target_for_session``。
        """
        cached = self.cache.get(session_id)
        if cached is not None:
            return cached
        return await asyncio.to_thread(self.target_for_session, session_id)

    def interrupt_stale_local_chats(
        self,
        *,
        service_url: str | None,
        active_session_ids: Collection[str] = (),
    ) -> int:
        """Atomically settle stale sandbox chats left running by an old process.

        With direct multi-instance routing enabled, only sessions explicitly
        owned by this service are eligible. Daemon/native runs and agent board
        task runs have their own startup recovery paths and must remain
        untouched.
        """
        active_ids = tuple(dict.fromkeys(active_session_ids))
        conditions = [
            SessionRow.status == SessionStatus.RUNNING.value,
            sa.or_(SessionRow.is_headless.is_(False), SessionRow.is_headless.is_(None)),
            # is_headless 曾经足以代表"有自己的恢复路径"，现在不够了：专业设计
            # 任务也是看板派的智能体执行，但它以前台身份建会话（要进左侧对话
            # 列表）。按 task_run 认才准——人工接管的看板会话没有 run，它就是
            # 普通交互会话，仍该被结算。
            #
            # 只豁免还没跑完的 run。run 终结之后那条 task_run 行会一直留着，而
            # 专业设计的会话交付后还能继续在工作台里聊——那些轮次没有 run，
            # recover_task_runs 只捞未终结的 run 也管不着它们，无条件豁免会让
            # 进程重启后的会话永远卡在 running，没有任何人来收尾。
            ~sa.exists(
                sa.select(1).where(
                    AgentBoardTaskRunRow.session_id == SessionRow.id,
                    AgentBoardTaskRunRow.state.in_(NONTERMINAL_TASK_RUN_STATES),
                )
            ),
            ~sa.exists(
                sa.select(1).where(
                    SessionRuntimeRow.session_id == SessionRow.id,
                    SessionRuntimeRow.runtime_type != "sandbox",
                )
            ),
        ]
        if service_url is not None:
            normalized_service_url = _normalize_service_url(service_url)
            conditions.append(
                sa.exists(
                    sa.select(1).where(
                        SessionServiceRoute.session_id == SessionRow.id,
                        SessionServiceRoute.service_url == normalized_service_url,
                    )
                )
            )
        if active_ids:
            conditions.append(~SessionRow.id.in_(active_ids))

        now = datetime.now(timezone.utc).isoformat()
        with self._sessionmaker() as session:
            result = session.execute(
                sa.update(SessionRow)
                .where(*conditions)
                .values(
                    status=SessionStatus.INTERRUPTED.value,
                    updated_at=now,
                    feedback_eligible_entry_id=None,
                )
            )
            session.commit()
        return db.rowcount(result)


def _normalize_service_url(value: str) -> str:
    raw = value.strip().rstrip("/")
    if not raw:
        raise ValueError("service url is empty")
    if "://" not in raw:
        raw = f"http://{raw}"
    parsed = urlparse(raw)
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        raise ValueError(f"invalid service url: {value!r}")
    return raw
