"""Per-process HTTP execution pools, charged only to verified users."""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import os
from dataclasses import dataclass

from fastapi import HTTPException, Request
from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Receive, Scope, Send

from .observability import observe_http_admission_active, observe_http_admission_rejection

_DETAIL = "request capacity is busy; retry later"
_HEADERS = {"Retry-After": "1", "Cache-Control": "no-store"}
_STATE_KEY = "_http_execution_lease"
# 与 platform_config_fanout.RELOAD_PATH 同一个值。那边 import 本模块的
# worker_count()，这里反向 import 会成环，所以两处各写一份并互相注释；
# tests/test_platform_config_fanout.py 盯着它们一致。
PLATFORM_CONFIG_RELOAD_PATH = "/internal/platform-config/reload"
logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class Limits:
    total: int
    per_user: int | None


# 这些池的总量和每用户上限都是部署级容量：多 worker 时必须均分，
# 否则每个进程各拿一整份，实际容量静默放大 N 倍。
#
# ``total`` 必须始终大于 ``per_user``：多 worker 下 total 会被均分而
# per_user 不会（见 scaled_limits），两者大小关系反了就会出现「单个用户
# 自己就能占满全局闸门」，把包括他自己在内的后续请求全部 429。
# ordinary 的 512 是部署级总量，4 worker 下每进程 128；per_user 保持 32，
# 所以不变量在 16 worker（512/16 = 32）以内成立。再往上需要同步调大 total，
# 否则会重新出现单用户占满全局。
_DEFAULT_LIMITS = {
    "ordinary": Limits(512, 32),
    "control": Limits(8, 2),
    "auth": Limits(20, None),
    "transport": Limits(64, None),
}

# 部署级覆盖，形如 ``ordinary=512,control=16``。只改总量，不改每用户上限。
# 不设即用 _DEFAULT_LIMITS，因此现有部署行为不变。
_ADMISSION_LIMITS_ENV = "BLADE_AGENT_HTTP_ADMISSION_LIMITS"


def _env_limit_overrides() -> dict[str, int]:
    """解析 ``<pool>=<total>`` 列表；非法项忽略并记日志，不阻断启动。"""
    raw = (os.environ.get(_ADMISSION_LIMITS_ENV) or "").strip()
    if not raw:
        return {}
    overrides: dict[str, int] = {}
    for item in raw.split(","):
        name, _, value = item.partition("=")
        name = name.strip()
        if name not in _DEFAULT_LIMITS:
            logger.warning("ignoring unknown admission pool %r", name)
            continue
        try:
            total = int(value.strip())
        except ValueError:
            logger.warning("ignoring non-numeric admission limit for %r", name)
            continue
        if total < 1:
            logger.warning("ignoring non-positive admission limit for %r", name)
            continue
        overrides[name] = total
    return overrides


def worker_count() -> int:
    """读当前部署的 Python worker 数；未设置或非法时为 1。

    单进程部署不设这个变量，行为与原来完全一致。
    """
    raw = (os.environ.get("BLADE_AGENT_PYTHON_WORKERS") or "").strip()
    if not raw:
        return 1
    try:
        value = int(raw)
    except ValueError:
        logger.warning("ignoring non-numeric BLADE_AGENT_PYTHON_WORKERS=%r", raw)
        return 1
    return value if value > 0 else 1


#: 不按 worker 数均分的池。见 ``scaled_limits`` 的说明：这些池的流量按来源
#: 钉在单个 worker 上，"负载会摊到 N 个 worker"这个均分前提不成立。
_UNSCALED_POOLS = frozenset({"control"})


def _scaled_total(name: str, limit: Limits, count: int) -> int:
    """单个池在一个 worker 上的实际总量。"""
    total = limit.total
    if count > 1 and name not in _UNSCALED_POOLS:
        total = max(1, total // count)
    if limit.per_user is not None and total <= limit.per_user:
        # 闸门不宽于单用户配额时，单个用户凭自己的配额就能占满它，把包括他
        # 自己在内的请求全部 429（#2719）。抬到刚好宽一格，并说清楚，免得
        # 运维按自己填的数字去推算实际容量。
        logger.warning(
            "admission pool %r total %d is not above its per-user cap %d; "
            "raising to %d",
            name,
            total,
            limit.per_user,
            limit.per_user + 1,
        )
        total = limit.per_user + 1
    return total


def scaled_limits(workers: int | None = None) -> dict[str, Limits]:
    """把池总量按 worker 数均分；每用户上限与 ``control`` 池原样保留。

    ``HTTPBudgets`` 的计数器在进程内。``total`` 是部署级容量，多 worker 下
    每个进程各有一份，不均分实际容量就会静默放大到 N 倍，限流形同失效。

    ``per_user`` 不能同样处理。nginx 按 ``blade_token`` 一致性 hash 分流，
    同一个用户的请求永远落在同一个 worker 上——那个进程的计数器看到的就是
    他的全部并发。再除以 N 等于把这个用户的限额凭空收紧 N 倍：4 worker 下
    ordinary 从 20 掉到 5，而前端打开一个项目页就会并发发十几个请求，于是
    正常使用被判成 "request capacity is busy"。

    均分的前提是负载会摊到 N 个 worker，而 hash 分流恰恰保证了单个用户不会
    被摊开。``total`` 满足这个前提，``per_user`` 不满足。

    ``control`` 同样不满足。它的流量不带 ``blade_token``，走的是
    ``nginx.conf.template`` 里 ``map`` 的空值分支 ``"" $remote_addr``——**按
    来源 IP 钉死**。所以一个来源的并发探测全部落在同一个 worker 上，而这正是
    这个池的真实流量形态：

    - 容器自己的 docker healthcheck 打 ``127.0.0.1``（``healthcheck.sh``），
      **整个容器的健康检查恒定同一个 worker**；
    - 一个 SDK 接入方一次页面加载的多个 ``OPTIONS`` 预检同来源同 worker；
    - 反向代理 / NAT 后面的一批真实用户共用一个 ``$remote_addr``，同样同 worker。

    把部署级的 8 除成每进程 1，就是让这些成串到达的请求去抢 1 个名额——实测
    8 worker 下并发 5 个 ``/api/version`` 有 4 个 429，容器自己的 healthcheck
    被自己的流量挤成 ``curl: (22) ... 429``，进而被判 unhealthy（#2933）。

    代价是部署级实际容量变成 ``8 × worker 数``。这个池装的是健康探测、版本探测、
    预检和停止端点，都很便宜，且 ``per_user`` 仍然把单个用户摁在 2；Go 网关的
    ``controlTotal`` 本来也不缩放，不除正好让两侧对齐，单 worker 部署行为不变。

    每个池至少留 1，否则 worker 数超过该池容量时会把该池降到 0，导致所有
    请求被拒而不是均分。除此之外还要守住「全局闸门宽于单用户配额」：两者反过来
    时，单个用户仅凭自己的配额就能占满整个闸门，把包括他自己在内的请求全部
    429（#2719 线上就是这个形态）。默认值本身满足，这条兜住 env 覆盖写小的
    情况，并且会记一条 warning——静默抬高运维填的数字会让人查不出实际容量。
    """
    count = workers if workers is not None else worker_count()
    overrides = _env_limit_overrides()
    base = {
        name: Limits(overrides.get(name, limit.total), limit.per_user)
        for name, limit in _DEFAULT_LIMITS.items()
    }
    return {
        name: Limits(total=_scaled_total(name, limit, count), per_user=limit.per_user)
        for name, limit in base.items()
    }


def overload_response() -> JSONResponse:
    return JSONResponse({"detail": _DETAIL}, status_code=429, headers=_HEADERS)


def _is_socketio_path(path: str) -> bool:
    return path == "/socket.io" or path.startswith("/socket.io/")


def request_class(scope: Scope) -> str | None:
    path = scope.get("path", "").rstrip("/")
    method = scope.get("method", "")
    if method == "OPTIONS":
        return "control"
    if path.startswith("/api/internal/socket/"):
        return None  # Service-authenticated bridge has its own bounded jobs.
    if path == "/api/internal/whoami":
        return None  # B1 has its own independent authentication pool.
    if path == PLATFORM_CONFIG_RELOAD_PATH:
        # 同容器另一个 worker 发来的配置重载通知，不是用户流量。落进 ordinary
        # 池的话，高负载下它会先被 429 掉，而发送方只记日志、不重试，那个 worker
        # 就一直停在旧配置上——恰恰是这套扇出要解决的问题。低频、且 nginx 对
        # /internal/ 一律 404，容器外发不进来。
        return None
    if _is_socketio_path(path):
        return "transport"
    if path == "/api/auth" or path.startswith("/api/auth/"):
        return "auth"
    if (method == "GET" and path == "/api/health") or path in {
        "/api/version",
        "/health",
        "/healthz",
        "/readyz",
    }:
        return "control"
    parts = path.strip("/").split("/")
    if method == "POST":
        if (
            len(parts) == 5
            and parts[:3] == ["api", "browser-extension", "sessions"]
            and parts[4] == "stop"
        ):
            return "control"
        if (
            len(parts) == 4
            and parts[:2] in (["api", "sessions"], ["api", "scheduled-tasks"])
            and parts[3] == "stop"
        ):
            return "control"
        if (
            len(parts) == 6
            and parts[:2] == ["api", "sessions"]
            and parts[3] == "background-tasks"
            and parts[5] == "stop"
        ):
            return "control"
        if (
            len(parts) == 7
            and parts[:3] == ["api", "agent-board", "projects"]
            and parts[4] == "board-tasks"
            and parts[6] == "stop"
        ):
            return "control"
        if (
            len(parts) == 6
            and parts[:3] == ["api", "daemon", "instances"]
            and parts[4:] == ["roam", "stop"]
        ):
            return "control"
    if method == "DELETE":
        if (
            len(parts) == 6
            and parts[:3] == ["api", "daemon", "instances"]
            and parts[4] == "cli-sessions"
        ):
            return "control"
        if (
            len(parts) == 7
            and parts[:2] == ["api", "sessions"]
            and parts[3] == "computers"
            and parts[5] == "exec"
        ):
            return "control"
    return "ordinary"


def defer_api_key_user_to_handler(request: Request) -> bool:
    """Template media chooses its query API key even after a valid header key.

    Keep middleware authentication unchanged, but let that handler reserve the
    final resource identity. It must do so before retrieving Hub credentials.
    """
    parts = request.scope.get("path", "").strip("/").split("/")
    return (
        request.method == "GET"
        and len(parts) >= 6
        and parts[:3] == ["api", "app-dev", "templates"]
        and bool(parts[3])
        and bool(parts[4])
        and parts[5] == "media"
        and (request.query_params.get("token") or "").strip().startswith("sk-blade-")
    )


def request_route_family(scope: Scope) -> str:
    parts = scope.get("path", "").strip("/").split("/")
    if len(parts) >= 4 and parts[:2] == ["api", "sessions"]:
        action = parts[3]
        if action in {"app-cli", "ls", "stop", "background-tasks"}:
            return action
        if (
            action in {"app-mirror", "browser"}
            and len(parts) >= 5
            and parts[4] == "health"
        ):
            return action + "-health"
        if action in {"files", "serve", "upload", "export"}:
            return "workspace-transfer"
        return "sessions"
    if parts == ["metrics"]:
        return "observability"
    if parts and parts[0] == "socket.io":
        return "socketio"
    if (
        len(parts) >= 2
        and parts[0] == "api"
        and parts[1]
        in {
            "observability",
            "search",
            "sessions",
            "agent-board",
            "auth",
            "version",
            "chat-groups",
            "projects",
            "daemon",
            "scheduled-tasks",
        }
    ):
        return parts[1]
    return "other"


class HTTPBudgets:
    def __init__(self, limits: dict[str, Limits] | None = None) -> None:
        # 默认按 worker 数均分，保持部署级总容量不变（见 scaled_limits）。
        self.limits = dict(limits or scaled_limits())
        self.active: dict[str, int] = {}
        self.users: dict[tuple[str, str], int] = {}
        self._rejections: dict[str, int] = {}
        self._samples: dict[tuple[str, str, str], int] = {}
        self._omitted_sample_events = 0
        self._log_timer: asyncio.TimerHandle | None = None

    def rejected(
        self, group: str, user_id: str | None = None, *, route_family: str = "other"
    ) -> None:
        kind = "user" if user_id is not None else "global"
        # Published here rather than at the call sites: every rejection path
        # already funnels through this method, so a new caller cannot forget to
        # count itself and silently under-report capacity problems.
        observe_http_admission_rejection(group, kind, route_family)
        key = f"{group}.{kind}"
        self._rejections[key] = self._rejections.get(key, 0) + 1
        if user_id is not None and len(user_id) > 128:
            user_id = "sha256:" + hashlib.sha256(user_id.encode()).hexdigest()
        sample = (group, route_family, user_id or "")
        if sample in self._samples or len(self._samples) < 32:
            self._samples[sample] = self._samples.get(sample, 0) + 1
        else:
            self._omitted_sample_events += 1
        if self._log_timer is None:
            self._log_timer = asyncio.get_running_loop().call_later(
                10, self.flush_rejections
            )

    def flush_rejections(self) -> None:
        if self._log_timer is not None:
            self._log_timer.cancel()
            self._log_timer = None
        if not self._rejections:
            return
        report = {
            "component": "python",
            "counts": self._rejections,
            "samples": [
                {"category": group, "route": route, "user_id": user, "count": count}
                for (group, route, user), count in self._samples.items()
            ],
            "omitted_sample_events": self._omitted_sample_events,
        }
        self._rejections = {}
        self._samples = {}
        self._omitted_sample_events = 0
        logger.warning("http_admission_rejected %s", json.dumps(report))

    def begin(self, group: str, route_family: str) -> _RequestLease | None:
        if self.active.get(group, 0) >= self.limits[group].total:
            self.rejected(group, route_family=route_family)
            return None
        self.active[group] = self.active.get(group, 0) + 1
        observe_http_admission_active(group, self.active[group])
        return _RequestLease(self, group, route_family)


class _RequestLease:
    def __init__(self, pools: HTTPBudgets, group: str, route_family: str) -> None:
        self.pools = pools
        self.group = group
        self.route_family = route_family
        self.user_id: str | None = None
        self.closed = False

    def admit(self, user_id: str) -> bool:
        if self.closed:
            return False
        if self.user_id is not None:
            return self.user_id == user_id
        limit = self.pools.limits[self.group].per_user
        if limit is None:
            return True
        key = (self.group, user_id)
        if self.pools.users.get(key, 0) >= limit:
            self.pools.rejected(self.group, user_id, route_family=self.route_family)
            return False
        self.user_id = user_id
        self.pools.users[key] = self.pools.users.get(key, 0) + 1
        return True

    def close(self) -> None:
        if self.closed:
            return
        self.closed = True
        self.pools.active[self.group] -= 1
        observe_http_admission_active(self.group, self.pools.active[self.group])
        if self.user_id is not None:
            key = (self.group, self.user_id)
            count = self.pools.users[key] - 1
            if count:
                self.pools.users[key] = count
            else:
                del self.pools.users[key]


def reserve_http_user(request: Request, user_id: str) -> bool:
    """Call only after existing authentication yields the local verified user."""
    lease = request.scope.get("state", {}).get(_STATE_KEY)
    return not isinstance(lease, _RequestLease) or lease.admit(user_id)


def require_http_user_capacity(request: Request, user_id: str) -> None:
    if not reserve_http_user(request, user_id):
        raise HTTPException(429, _DETAIL, headers=_HEADERS)


class HTTPAdmission:
    def __init__(
        self,
        app: ASGIApp,
        *,
        budgets: HTTPBudgets,
        rejection_app: ASGIApp,
        socketio_only: bool = False,
    ) -> None:
        self.app = app
        self.budgets = budgets
        self.rejection_app = rejection_app
        self.socketio_only = socketio_only

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "lifespan":
            try:
                await self.app(scope, receive, send)
            finally:
                self.budgets.flush_rejections()
            return
        group = request_class(scope) if scope["type"] == "http" else None
        # Socket.IO is dispatched outside FastAPI. Ownership follows its path,
        # even when an OPTIONS request belongs to the control pool.
        if (
            group is None
            or _is_socketio_path(scope.get("path", "")) != self.socketio_only
        ):
            await self.app(scope, receive, send)
            return
        lease = self.budgets.begin(group, request_route_family(scope))
        if lease is None:
            await self.rejection_app(scope, receive, send)
            return
        scope.setdefault("state", {})[_STATE_KEY] = lease
        try:
            await self.app(scope, receive, send)
        finally:
            lease.close()
