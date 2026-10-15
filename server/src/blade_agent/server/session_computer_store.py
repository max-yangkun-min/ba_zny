"""会话 ↔ 远程电脑的关联，以及"这台电脑现在是什么状态"的唯一推导处。

记录会话可以操作哪些远程机器（1:N）；智能体和工作目录始终位于沙盒。

在线判定只读库里的 ``last_seen_at``，不做任何实时探测——一是列表要能在电脑离线时
照常返回，二是 ``DaemonRegistry`` 是进程内内存状态，多副本部署下另一个副本上的
daemon 会被误判成离线，查库反而是正确的那个口径。
"""

from __future__ import annotations

import threading
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path, PurePosixPath, PureWindowsPath

import sqlalchemy as sa
from sqlalchemy.orm import Session

from blade_agent.host import db
from blade_agent.host.db_models import SessionRow

from .daemon_store import DaemonInstance
from .db_models import SessionComputerRow

# 心跳每 30 秒一次（socketio_daemon.py 的 HEARTBEAT_INTERVAL）。漏 3 拍算离线：
# 调小了会让正常网络抖动被显示成离线，调大了离线电脑会一直挂着"在线"。
ONLINE_TTL_SECONDS = 90


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _now_iso() -> str:
    return _now().isoformat()


def is_online(last_seen_at: str | None, now: datetime | None = None) -> bool:
    """心跳时间是否足够新。``now`` 可注入，测试不依赖真实时钟。"""
    if not last_seen_at:
        return False
    try:
        seen = datetime.fromisoformat(last_seen_at)
    except ValueError:
        return False
    if seen.tzinfo is None:
        seen = seen.replace(tzinfo=timezone.utc)
    # 时钟偏差导致 last_seen_at 落在未来时算在线：那说明刚刚才写过。
    return ((now or _now()) - seen).total_seconds() < ONLINE_TTL_SECONDS


def safe_label(text: str) -> str:
    """剥掉控制字符，供插进**面向人的文案**时使用。

    label 来自远程机器的 hostname，改名接口也接受任意字符串，都是用户可控输入。
    CLI 打印服务端返回的 detail 时是原样输出的，不会再过一遍它自己的渲染清洗，
    所以 ESC 之类的字符能从这里注入 ANSI 序列改写整行终端。

    只清洗文案，不清洗数据：``ComputerResponse.label`` 仍返回库里的原值，
    否则会出现"列表里看到的名字"和"能匹配上的名字"不是同一个的错位。
    """
    return "".join(ch for ch in text if ch.isprintable() or ch == " ")


def computer_home(instance: DaemonInstance) -> str | None:
    """从 ``blade_home``（形如 ``<home>/.blade``）反推那台机器的用户主目录。

    库里没有单独的 home 列，而 daemon 连上来时报的 ``blade_home`` 一定是 home 下的
    ``.blade``，取父目录即可——不必为此新增列，也不必实时去问电脑。
    """
    blade_home = (instance.blade_home or "").strip()
    if not blade_home:
        return None
    path_type = (
        PureWindowsPath
        if PureWindowsPath(blade_home).drive or "\\" in blade_home
        else PurePosixPath
    )
    return str(path_type(blade_home).parent)


class AmbiguousComputerRef(Exception):
    """同一用户名下多台电脑重名。静默选一台等于安静地在错的机器上干活。"""

    def __init__(self, ref: str, candidates: list[DaemonInstance]) -> None:
        self.ref = ref
        self.candidates = candidates
        super().__init__(f"有 {len(candidates)} 台电脑都叫「{ref}」")


@dataclass(frozen=True)
class SessionComputerView:
    """一台电脑在某个会话眼里的样子。前端和 CLI 都直接用这份结论，不各自重算。"""

    id: str
    label: str
    hostname: str | None
    os: str | None
    arch: str | None
    home: str | None
    workspace: str | None
    blade_home: str | None
    allowed_paths: list[str]
    agent_runtimes: list[dict]
    daemon_version: str | None
    created_at: str
    last_seen_at: str | None
    online: bool
    enabled: bool


def build_views(
    instances: list[DaemonInstance],
    links: dict[str, bool],
    *,
    now: datetime | None = None,
) -> list[SessionComputerView]:
    """Combine registered computers with explicit session links."""
    moment = now or _now()
    views: list[SessionComputerView] = []
    for inst in instances:
        views.append(
            SessionComputerView(
                id=inst.id,
                label=inst.label,
                hostname=inst.hostname,
                os=inst.os,
                arch=inst.arch,
                home=computer_home(inst),
                workspace=inst.workspace,
                blade_home=inst.blade_home,
                allowed_paths=inst.allowed_paths,
                agent_runtimes=inst.agent_runtimes,
                daemon_version=inst.daemon_version,
                created_at=inst.created_at,
                last_seen_at=inst.last_seen_at,
                online=is_online(inst.last_seen_at, moment),
                enabled=links.get(inst.id, False),
            )
        )
    return views


def resolve_computer(instances: list[DaemonInstance], ref: str) -> DaemonInstance | None:
    """按 label（大小写不敏感）或 id 找电脑。重名报错，不自动选一台。

    id 优先，但**只在真的存在这个 id 时**才算命中：``dmi_`` 只是习惯前缀，不是保留字，
    用户完全可以把电脑改名叫 ``dmi_lab``。按前缀判断会让这台电脑在 list 里看得见、
    却 info/start/stop 全说找不到。
    """
    text = ref.strip()
    if not text:
        return None
    by_id = next((i for i in instances if i.id == text), None)
    if by_id is not None:
        return by_id
    # 两边都 strip 再比：改名接口会 strip，但 hostname 推出来的 label 不会，
    # 于是"列表里显示的名字"照着敲会 404——看得见却用不了。
    folded = text.casefold()
    hits = [i for i in instances if i.label.strip().casefold() == folded]
    if len(hits) > 1:
        raise AmbiguousComputerRef(text, hits)
    return hits[0] if hits else None


class SessionComputerStore:
    """``session_computers`` 表的读写。线程安全。"""

    def __init__(self, db_path: Path) -> None:
        self._sessionmaker = db.get_sessionmaker(db_path)
        self._lock = threading.Lock()

    def _session(self) -> Session:
        return self._sessionmaker()

    def set_enabled(
        self, session_id: str, daemon_id: str, user_id: str, enabled: bool
    ) -> None:
        """启动或停止，幂等。停止写 ``enabled=False`` 而不是删行。

        用 upsert 而不是"先查再写"：``self._lock`` 只挡得住本进程，多副本部署下
        两个副本同时启动同一台电脑会在 INSERT 上撞主键。
        """
        now = _now_iso()
        with self._lock, self._session() as s:
            stmt = db.dialect_insert(s)(SessionComputerRow).values(
                session_id=session_id,
                daemon_id=daemon_id,
                user_id=user_id,
                enabled=enabled,
                created_at=now,
                updated_at=now,
            )
            stmt = stmt.on_conflict_do_update(
                index_elements=["session_id", "daemon_id"],
                set_={
                    "enabled": stmt.excluded.enabled,
                    "user_id": stmt.excluded.user_id,
                    "updated_at": stmt.excluded.updated_at,
                },
            )
            s.execute(stmt)
            s.commit()

    def links(self, session_id: str) -> dict[str, bool]:
        with self._session() as s:
            rows = s.execute(
                sa.select(
                    SessionComputerRow.daemon_id, SessionComputerRow.enabled
                ).where(SessionComputerRow.session_id == session_id)
            ).all()
        return {str(row[0]): bool(row[1]) for row in rows}

    def is_enabled(self, session_id: str, daemon_id: str) -> bool:
        with self._session() as s:
            row = s.execute(
                sa.select(SessionComputerRow.enabled).where(
                    SessionComputerRow.session_id == session_id,
                    SessionComputerRow.daemon_id == daemon_id,
                )
            ).first()
        return bool(row[0]) if row is not None else False

    def allows_session_event(self, session_id: str, daemon_id: str, user_id: str) -> bool:
        """Authorize pushed computer data against a live, owned session in one query."""
        with self._session() as s:
            return s.scalar(
                sa.select(
                    sa.exists().where(
                        SessionComputerRow.session_id == session_id,
                        SessionComputerRow.daemon_id == daemon_id,
                        SessionComputerRow.user_id == user_id,
                        SessionComputerRow.enabled.is_(True),
                        SessionRow.id == SessionComputerRow.session_id,
                        SessionRow.user_id == user_id,
                    )
                )
            ) is True

    def delete_by_daemon(self, daemon_id: str) -> int:
        """电脑被删除时连带清理，否则残留行会让列表冒出幽灵项。"""
        with self._lock, self._session() as s:
            result = s.execute(
                sa.delete(SessionComputerRow).where(
                    SessionComputerRow.daemon_id == daemon_id
                )
            )
            s.commit()
        return db.rowcount(result)

    def delete_by_session(self, session_id: str) -> int:
        with self._lock, self._session() as s:
            result = s.execute(
                sa.delete(SessionComputerRow).where(
                    SessionComputerRow.session_id == session_id
                )
            )
            s.commit()
        return db.rowcount(result)
