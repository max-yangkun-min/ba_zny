"""Daemon store — 密钥管理 + 实例自动注册。

密钥：每用户一个，存 user_preferences，重置作废旧的（已连接 daemon 强制下线）。
实例：daemon 连接时按 machine_id 自动 upsert 到 daemon_instances 表。
"""

from __future__ import annotations

import asyncio
import contextvars
import json
import secrets
import threading
import uuid
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from datetime import datetime, timezone
from functools import partial
from pathlib import Path
from typing import ParamSpec, TypeVar

import sqlalchemy as sa
from sqlalchemy.orm import Session

from . import db
from .auth import UserDB
from .db_models import DaemonInstanceRow

KEY_PREFIX = "dk_"
KEY_HEX_LEN = 8
ID_PREFIX = "dmi_"
PREF_KEY = "daemon.key"
PREF_DEFAULT_RUNTIME = "runtime.default"


# Store writes already serialize on DaemonStore._lock. Queue them without parking
# default-executor threads on that lock. Running transactions finish on cancellation.
_DAEMON_STORE_WRITES = ThreadPoolExecutor(max_workers=1, thread_name_prefix="daemon-store")


_P = ParamSpec("_P")
_T = TypeVar("_T")


async def run_daemon_store_write(
    func: Callable[_P, _T], /, *args: _P.args, **kwargs: _P.kwargs
) -> _T:
    call = partial(contextvars.copy_context().run, func, *args, **kwargs)
    return await asyncio.get_running_loop().run_in_executor(_DAEMON_STORE_WRITES, call)


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def label_from_hostname(hostname: str) -> str:
    """由 hostname 推出可用作名字的 label。

    hostname 来自 daemon 连接时的查询参数，是外部输入。它和改名接口写的是同一列，
    所以要过同一套约束：斜杠会让 ``/computers/{名字}`` 这类单段路径参数匹配不上，
    控制字符会被打进终端。只在这里清洗，``hostname`` 列仍存原值。
    """
    cleaned = "".join(
        ch for ch in hostname if ch.isprintable() or ch == " "
    ).replace("/", "-").replace("\\", "-")
    return cleaned.strip()


@dataclass(frozen=True)
class DaemonInstance:
    id: str
    user_id: str
    machine_id: str
    label: str
    hostname: str | None
    os: str | None
    arch: str | None
    blade_home: str | None
    workspace: str | None
    allowed_paths: list[str]
    agent_runtimes: list[dict]
    daemon_version: str | None
    created_at: str
    last_seen_at: str | None


_COLUMNS = (
    DaemonInstanceRow.id,
    DaemonInstanceRow.user_id,
    DaemonInstanceRow.machine_id,
    DaemonInstanceRow.label,
    DaemonInstanceRow.hostname,
    DaemonInstanceRow.os,
    DaemonInstanceRow.arch,
    DaemonInstanceRow.blade_home,
    DaemonInstanceRow.workspace,
    DaemonInstanceRow.allowed_paths,
    DaemonInstanceRow.agent_runtimes,
    DaemonInstanceRow.created_at,
    DaemonInstanceRow.last_seen_at,
    DaemonInstanceRow.daemon_version,
)


def _row_to_instance(row) -> DaemonInstance:  # noqa: ANN001
    allowed_raw = row[9]
    try:
        allowed = json.loads(allowed_raw) if allowed_raw else ["~/"]
    except (json.JSONDecodeError, TypeError):
        allowed = ["~/"]
    runtimes_raw = row[10]
    try:
        runtimes = json.loads(runtimes_raw) if runtimes_raw else []
    except (json.JSONDecodeError, TypeError):
        runtimes = []
    if not isinstance(runtimes, list):
        runtimes = []
    return DaemonInstance(
        id=str(row[0]),
        user_id=str(row[1]),
        machine_id=str(row[2]),
        label=str(row[3]),
        hostname=row[4],
        os=row[5],
        arch=row[6],
        blade_home=row[7],
        workspace=row[8],
        allowed_paths=allowed,
        agent_runtimes=runtimes,
        created_at=str(row[11]),
        last_seen_at=row[12],
        daemon_version=row[13],
    )


class DaemonStore:
    """daemon 密钥 + 实例管理。线程安全。"""

    def __init__(self, db_path: Path) -> None:
        self._db_path = db_path
        self._sessionmaker = db.get_sessionmaker(db_path)
        self._user_db = UserDB(db_path)
        self._lock = threading.Lock()
        self._legacy_instance_key_column = False
        if db.is_sqlite(db_path):
            self._ensure_sqlite_legacy_columns()

    def _ensure_sqlite_legacy_columns(self) -> None:
        """补齐存量 SQLite daemon_instances 表的历史新增列。

        ``create_all(checkfirst=True)`` 不会修改已存在的表。老库缺 machine_id 时，
        GET /api/daemon/instances 会在 SELECT 阶段直接报 no such column。
        """
        engine = db.get_engine(self._db_path)
        with engine.begin() as conn:
            cols = {
                row[1] for row in conn.exec_driver_sql("PRAGMA table_info(daemon_instances)")
            }
            if not cols:
                return
            self._legacy_instance_key_column = "key" in cols
            for column, decl in (
                ("machine_id", "TEXT"),
                ("hostname", "TEXT"),
                ("os", "TEXT"),
                ("arch", "TEXT"),
                ("blade_home", "TEXT"),
                ("workspace", "TEXT"),
                ("allowed_paths", "TEXT NOT NULL DEFAULT '[\"~/\"]'"),
                ("agent_runtimes", "TEXT NOT NULL DEFAULT '[]'"),
                ("last_seen_at", "TEXT"),
                ("daemon_version", "TEXT"),
            ):
                if column not in cols:
                    conn.exec_driver_sql(f"ALTER TABLE daemon_instances ADD COLUMN {column} {decl}")
            if "machine_id" not in cols:
                conn.exec_driver_sql(
                    "UPDATE daemon_instances SET machine_id = id WHERE machine_id IS NULL"
                )
            if "key" in cols:
                # 旧库 key 列常带 UNIQUE 约束，多行不能共用同一个值；用各自的 id 填充。
                conn.exec_driver_sql(
                    "UPDATE daemon_instances SET key = id WHERE key IS NULL OR key = ''"
                )

    def _session(self) -> Session:
        return self._sessionmaker()

    # ---- 密钥管理（单 key，存 user_preferences）----

    def generate_key(self, user_id: str) -> str:
        """生成新密钥，作废旧的。返回明文。"""
        plaintext = f"{KEY_PREFIX}{secrets.token_hex(KEY_HEX_LEN)}"
        self._user_db.set_preference(user_id, PREF_KEY, plaintext)
        return plaintext

    def get_key(self, user_id: str) -> str | None:
        return self._user_db.get_preference(user_id, PREF_KEY)

    def revoke_key(self, user_id: str) -> None:
        self._user_db.set_preference(user_id, PREF_KEY, "")

    def verify_key(self, key: str) -> tuple[str, str] | None:
        """验证 key，返回 (user_id, key) 或 None。

        遍历所有用户的 daemon.key preference 匹配。
        生产环境应加索引或缓存优化。
        """
        if not key.startswith(KEY_PREFIX):
            return None
        with self._session() as s:
            from .db_models import UserPreference
            row = s.execute(
                sa.select(UserPreference.user_id).where(
                    UserPreference.key == PREF_KEY,
                    UserPreference.value == key,
                )
            ).first()
        if row is None:
            return None
        return (str(row[0]), key)

    # ---- 实例管理（自动 upsert）----

    def upsert_instance(
        self,
        user_id: str,
        machine_id: str,
        *,
        hostname: str | None = None,
        os: str | None = None,
        arch: str | None = None,
        blade_home: str | None = None,
        workspace: str | None = None,
        daemon_version: str | None = None,
    ) -> DaemonInstance:
        """daemon 连接时自动创建或更新实例。"""
        now = _now_iso()
        with self._lock, self._session() as s:
            existing = s.execute(
                sa.select(
                    DaemonInstanceRow.id,
                    DaemonInstanceRow.label,
                    DaemonInstanceRow.hostname,
                ).where(
                    DaemonInstanceRow.user_id == user_id,
                    DaemonInstanceRow.machine_id == machine_id,
                )
            ).first()
            if existing is not None:
                instance_id = str(existing[0])
                current_label = str(existing[1] or "")
                current_hostname = str(existing[2] or "")
                values: dict = {"last_seen_at": now}
                if hostname is not None:
                    values["hostname"] = hostname
                    # 只有名字还是自动跟着 hostname 走的时候才更新它。用户改过名之后
                    # 再冲掉，改名就等于没生效——重连一次就回去了，而按显示的名字
                    # 寻址会开始 404。
                    #
                    # 库里还没记过 hostname 的行（老 schema 留下的）也算自动：它的
                    # label 本来就是当年自动登记的，让第一次上报的 hostname 认领它。
                    # 代价是"老行改名后还没重连过"这一种情况会被冲掉一次，之后收敛。
                    automatic = not current_hostname or current_label == label_from_hostname(
                        current_hostname
                    )
                    if automatic:
                        values["label"] = label_from_hostname(hostname) or hostname
                if os is not None:
                    values["os"] = os
                if arch is not None:
                    values["arch"] = arch
                if blade_home is not None:
                    values["blade_home"] = blade_home
                if workspace is not None:
                    values["workspace"] = workspace
                if daemon_version is not None:
                    values["daemon_version"] = daemon_version
                s.execute(
                    sa.update(DaemonInstanceRow)
                    .where(DaemonInstanceRow.id == instance_id)
                    .values(**values)
                )
            else:
                instance_id = f"{ID_PREFIX}{uuid.uuid4().hex[:12]}"
                insert_values = {
                    "id": instance_id,
                    "user_id": user_id,
                    "machine_id": machine_id,
                    "label": label_from_hostname(hostname or "") or machine_id,
                    "hostname": hostname,
                    "os": os,
                    "arch": arch,
                    "blade_home": blade_home,
                    "workspace": workspace,
                    "created_at": now,
                    "last_seen_at": now,
                    "daemon_version": daemon_version,
                }
                if self._legacy_instance_key_column:
                    # 早期本地库把 daemon key 存在 daemon_instances.key，列为 NOT NULL 且常带 UNIQUE。
                    # 新架构已改为 user_preferences，这里用唯一的 instance_id 作占位值，
                    # 避免多台机器共用空字符串撞上 UNIQUE 约束。
                    s.execute(
                        sa.text(
                            """
                            INSERT INTO daemon_instances (
                                id, user_id, machine_id, label, hostname, os, arch,
                                blade_home, workspace, created_at, last_seen_at, key
                            ) VALUES (
                                :id, :user_id, :machine_id, :label, :hostname, :os, :arch,
                                :blade_home, :workspace, :created_at, :last_seen_at, :key
                            )
                            """
                        ),
                        {**insert_values, "key": instance_id},
                    )
                else:
                    s.execute(
                        sa.insert(DaemonInstanceRow).values(
                            **insert_values,
                        )
                    )
            s.commit()
            row = s.execute(
                sa.select(*_COLUMNS).where(DaemonInstanceRow.id == instance_id)
            ).first()
        assert row is not None
        return _row_to_instance(row)

    def list_instances(self, user_id: str) -> list[DaemonInstance]:
        with self._session() as s:
            rows = s.execute(
                sa.select(*_COLUMNS)
                .where(DaemonInstanceRow.user_id == user_id)
                # 按接入时间排，不按最后在线时间：后者会让列表随着谁上下线不断
                # 重排，用户刷新一次页面顺序就变了。
                .order_by(DaemonInstanceRow.created_at.asc(), DaemonInstanceRow.id.asc())
            ).all()
        return [_row_to_instance(r) for r in rows]

    def get_instance(self, instance_id: str) -> DaemonInstance | None:
        with self._session() as s:
            row = s.execute(
                sa.select(*_COLUMNS).where(DaemonInstanceRow.id == instance_id)
            ).first()
        return _row_to_instance(row) if row else None

    def delete_instance(self, instance_id: str, user_id: str) -> bool:
        with self._lock, self._session() as s:
            result = s.execute(
                sa.delete(DaemonInstanceRow).where(
                    DaemonInstanceRow.id == instance_id,
                    DaemonInstanceRow.user_id == user_id,
                )
            )
            s.commit()
            return db.rowcount(result) > 0

    def update_label(self, instance_id: str, user_id: str, label: str) -> bool:
        cleaned = label.strip()
        if not cleaned:
            return False
        with self._lock, self._session() as s:
            result = s.execute(
                sa.update(DaemonInstanceRow)
                .where(
                    DaemonInstanceRow.id == instance_id,
                    DaemonInstanceRow.user_id == user_id,
                )
                .values(label=cleaned)
            )
            s.commit()
            return db.rowcount(result) > 0

    def update_allowed_paths(self, instance_id: str, user_id: str, paths: list[str]) -> list[str]:
        cleaned = [p.strip() for p in paths if p.strip()]
        if not cleaned:
            cleaned = ["~/"]
        with self._lock, self._session() as s:
            s.execute(
                sa.update(DaemonInstanceRow)
                .where(
                    DaemonInstanceRow.id == instance_id,
                    DaemonInstanceRow.user_id == user_id,
                )
                .values(allowed_paths=json.dumps(cleaned))
            )
            s.commit()
        return cleaned

    def touch_heartbeat(self, instance_id: str) -> None:
        with self._lock, self._session() as s:
            s.execute(
                sa.update(DaemonInstanceRow)
                .where(DaemonInstanceRow.id == instance_id)
                .values(last_seen_at=_now_iso())
            )
            s.commit()

    def sync_agent_runtimes(self, instance_id: str, runtimes: list[dict]) -> None:
        """同步 daemon 当前发现的运行时；缺席的旧运行时标记为 unavailable。"""
        normalized: dict[str, dict] = {}
        for runtime in runtimes:
            if not isinstance(runtime, dict):
                continue
            runtime_id = str(runtime.get("id") or "").strip()
            provider = str(runtime.get("provider") or "").strip()
            if not runtime_id or not provider:
                continue
            capabilities = runtime.get("capabilities")
            if not isinstance(capabilities, dict):
                capabilities = {}
            normalized[runtime_id] = {
                "id": runtime_id,
                "provider": provider,
                "protocol": str(runtime.get("protocol") or "").strip(),
                "display_name": str(runtime.get("display_name") or provider).strip(),
                "version": str(runtime.get("version") or "").strip(),
                "status": str(runtime.get("status") or "ready").strip(),
                "capabilities": {
                    str(key): bool(value) for key, value in capabilities.items()
                },
                "diagnostic": str(runtime.get("diagnostic") or "").strip() or None,
            }

        with self._lock, self._session() as s:
            row = s.execute(
                sa.select(DaemonInstanceRow.agent_runtimes).where(
                    DaemonInstanceRow.id == instance_id
                )
            ).first()
            if row is None:
                return
            try:
                previous = json.loads(row[0]) if row[0] else []
            except (json.JSONDecodeError, TypeError):
                previous = []
            if not isinstance(previous, list):
                previous = []
            merged: dict[str, dict] = {}
            for runtime in previous:
                if isinstance(runtime, dict) and runtime.get("id"):
                    old = dict(runtime)
                    old["status"] = "unavailable"
                    merged[str(old["id"])] = old
            merged.update(normalized)
            s.execute(
                sa.update(DaemonInstanceRow)
                .where(DaemonInstanceRow.id == instance_id)
                .values(agent_runtimes=json.dumps(list(merged.values()), ensure_ascii=False))
            )
            s.commit()
