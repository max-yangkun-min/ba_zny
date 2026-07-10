"""SQLite/PG-backed store for software factory homepage——SQLAlchemy ORM，双 SQLite/PG。

行为变更（见 docs/specs/260710-host-pg-migration/03-六个业务store.md §6）：现网连接
从未开 ``PRAGMA foreign_keys=ON``，DDL 里声明的 ``ON DELETE CASCADE`` 从未真正生效；
共享 engine 后 SQLite/PG 都会真正强制外键，``delete_for_user`` 删除 software 时
shared_file/topic/topic_module 会被数据库级联删除。
"""

from __future__ import annotations

import json
import sqlite3
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import sqlalchemy as sa
from sqlalchemy.pool import StaticPool
from sqlalchemy.orm import sessionmaker

from .. import db
from ..db_models import Base
from ..db_models import SoftwareFactorySharedFile as SharedFileRow
from ..db_models import SoftwareFactorySoftware as SoftwareRow
from ..db_models import SoftwareFactoryTopic as TopicRow
from ..db_models import SoftwareFactoryTopicModule as TopicModuleRow
from .mappers import shared_row_to_record, topic_module_row_to_record, topic_row_to_record
from .models import (
    _OUTPUT_STATUSES,
    _VALID_TRANSITIONS,
    MODULE_BLUEPRINTS,
    ModuleBlueprint,
    SoftwareFactorySharedFile,
    SoftwareFactorySoftware,
    SoftwareFactoryTopic,
    SoftwareFactoryTopicModule,
    get_current_module_status,
    get_current_round,
)
from .share_sync import sync_tree_from_share, sync_tree_into_share


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


_SOFTWARE_COLUMNS = (
    SoftwareRow.id,
    SoftwareRow.user_id,
    SoftwareRow.name,
    SoftwareRow.description,
    SoftwareRow.issue_session_id,
    SoftwareRow.created_at,
    SoftwareRow.updated_at,
)

_SHARED_FILE_COLUMNS = (
    SharedFileRow.id,
    SharedFileRow.software_id,
    SharedFileRow.module_key,
    SharedFileRow.module_name,
    SharedFileRow.session_id,
    SharedFileRow.file_path,
    SharedFileRow.file_name,
    SharedFileRow.created_at,
    SharedFileRow.updated_at,
)

_TOPIC_COLUMNS = (
    TopicRow.id,
    TopicRow.software_id,
    TopicRow.topic_key,
    TopicRow.title,
    TopicRow.description,
    TopicRow.order_index,
    TopicRow.created_at,
    TopicRow.updated_at,
)

_TOPIC_MODULE_JOIN_COLUMNS = (
    TopicModuleRow.software_id,
    TopicModuleRow.topic_key,
    TopicRow.title,
    TopicRow.description,
    TopicModuleRow.module_key,
    TopicModuleRow.module_name,
    TopicModuleRow.required,
    TopicModuleRow.enabled,
    TopicModuleRow.order_index,
    TopicModuleRow.session_id,
    TopicModuleRow.sub_key,
    TopicModuleRow.label,
    TopicModuleRow.opt,
    TopicModuleRow.assignee_name,
    TopicModuleRow.assignee_type,
    TopicModuleRow.timeline_json,
    TopicModuleRow.created_at,
    TopicModuleRow.updated_at,
)


def _topic_module_join_stmt(software_id: int) -> sa.Select[Any]:
    return (
        sa.select(*_TOPIC_MODULE_JOIN_COLUMNS)
        .select_from(TopicModuleRow)
        .join(
            TopicRow,
            sa.and_(
                TopicRow.software_id == TopicModuleRow.software_id,
                TopicRow.topic_key == TopicModuleRow.topic_key,
            ),
        )
        .where(TopicModuleRow.software_id == software_id)
        .order_by(TopicRow.order_index.asc(), TopicModuleRow.order_index.asc())
    )


class SoftwareFactoryStore:
    """SQLite/PG-backed software factory store.

    ``db_path`` 除定位数据库外还承担 workspace 根定位
    （``workspace_root = db_path.parent``）；PG 模式下路径仍必须传真实
    ``workspace/.sessions.db``，该推导不因存储后端切换而改变。
    """

    def __init__(
        self,
        db_path: Path,
        conn: sqlite3.Connection | None = None,
        module_blueprints: tuple[ModuleBlueprint, ...] | None = None,
    ) -> None:
        self._db_path = db_path
        self._lock = threading.RLock()
        self._module_blueprints = module_blueprints or MODULE_BLUEPRINTS
        if conn is not None:
            engine = sa.create_engine(
                "sqlite://", creator=lambda: conn, poolclass=StaticPool, future=True
            )
            Base.metadata.create_all(engine, checkfirst=True)
            self._sessionmaker = sessionmaker(
                bind=engine, autoflush=False, expire_on_commit=False, future=True
            )
        else:
            self._sessionmaker = db.get_sessionmaker(db_path)
            if db.is_sqlite(db_path):
                self._ensure_sqlite_legacy_columns()

    def _ensure_sqlite_legacy_columns(self) -> None:
        engine = db.get_engine(self._db_path)
        with engine.begin() as conn:
            software_cols = {
                row[1] for row in conn.exec_driver_sql("PRAGMA table_info(software_factory_software)")
            }
            if "issue_session_id" not in software_cols:
                conn.exec_driver_sql(
                    "ALTER TABLE software_factory_software ADD COLUMN issue_session_id TEXT"
                )
            conn.exec_driver_sql("DROP TABLE IF EXISTS software_factory_module")

            topic_cols = {
                row[1] for row in conn.exec_driver_sql("PRAGMA table_info(software_factory_topic)")
            }
            if "description" not in topic_cols:
                conn.exec_driver_sql(
                    "ALTER TABLE software_factory_topic ADD COLUMN description TEXT NOT NULL DEFAULT ''"
                )

            module_cols = {
                row[1]
                for row in conn.exec_driver_sql("PRAGMA table_info(software_factory_topic_module)")
            }
            if "assignee_name" not in module_cols:
                conn.exec_driver_sql(
                    "ALTER TABLE software_factory_topic_module ADD COLUMN assignee_name TEXT"
                )
            if "assignee_type" not in module_cols:
                conn.exec_driver_sql(
                    "ALTER TABLE software_factory_topic_module ADD COLUMN assignee_type TEXT"
                )
            if "sub_key" not in module_cols:
                # 老库整表重建：加 sub_key/label/opt 列（一次性迁移，PG 空库无此问题）。
                conn.exec_driver_sql(
                    """
                    CREATE TABLE software_factory_topic_module_new (
                        software_id   INTEGER NOT NULL,
                        topic_key     TEXT NOT NULL,
                        module_key    TEXT NOT NULL,
                        module_name   TEXT NOT NULL,
                        required      INTEGER NOT NULL DEFAULT 0,
                        enabled       INTEGER NOT NULL DEFAULT 1,
                        order_index   INTEGER NOT NULL DEFAULT 0,
                        session_id    TEXT,
                        sub_key       TEXT NOT NULL DEFAULT 'default',
                        label         TEXT NOT NULL DEFAULT '',
                        opt           TEXT NOT NULL DEFAULT '{}',
                        assignee_name TEXT,
                        assignee_type TEXT,
                        timeline_json TEXT NOT NULL DEFAULT '[]',
                        created_at    TEXT NOT NULL,
                        updated_at    TEXT NOT NULL,
                        PRIMARY KEY (software_id, topic_key, module_key, sub_key),
                        FOREIGN KEY (software_id, topic_key)
                            REFERENCES software_factory_topic(software_id, topic_key)
                            ON DELETE CASCADE
                    )
                    """
                )
                conn.exec_driver_sql(
                    """
                    INSERT INTO software_factory_topic_module_new
                        (software_id, topic_key, module_key, module_name, required, enabled,
                         order_index, session_id, sub_key, label, opt, assignee_name, assignee_type,
                         timeline_json, created_at, updated_at)
                    SELECT software_id, topic_key, module_key, module_name, required, enabled,
                           order_index, session_id, 'default', '', '{}', assignee_name, assignee_type,
                           timeline_json, created_at, updated_at
                    FROM software_factory_topic_module
                    """
                )
                conn.exec_driver_sql("DROP TABLE software_factory_topic_module")
                conn.exec_driver_sql(
                    "ALTER TABLE software_factory_topic_module_new "
                    "RENAME TO software_factory_topic_module"
                )
                conn.exec_driver_sql(
                    "CREATE INDEX IF NOT EXISTS idx_software_factory_topic_module_order "
                    "ON software_factory_topic_module(software_id, topic_key, order_index ASC)"
                )
            for blueprint in self._module_blueprints:
                conn.exec_driver_sql(
                    "UPDATE software_factory_topic_module SET module_name = ? "
                    "WHERE module_key = ? AND module_name != ?",
                    (blueprint.name, blueprint.key, blueprint.name),
                )

    @property
    def workspace_root(self) -> Path:
        return self._db_path.parent.resolve()

    def factory_root_dir(self, software_id: int) -> Path:
        return self.workspace_root / "vibe_coding_factory" / str(software_id)

    def factory_share_dir(self, software_id: int) -> Path:
        return self.factory_root_dir(software_id) / ".share"

    def factory_workspace_dir(self, software_id: int) -> Path:
        return self.factory_root_dir(software_id) / "workspace"

    def ensure_factory_share_dir(self, software_id: int) -> Path:
        share_dir = self.factory_share_dir(software_id)
        share_dir.mkdir(parents=True, exist_ok=True)
        return share_dir

    def ensure_factory_workspace_dir(self, software_id: int) -> Path:
        workspace_dir = self.factory_workspace_dir(software_id)
        workspace_dir.mkdir(parents=True, exist_ok=True)
        return workspace_dir

    def sync_share_to_session(self, software_id: int, session_workspace: Path) -> Path:
        """将 factory share 目录的内容复制到 session workspace/.share。"""
        share_dir = self.ensure_factory_share_dir(software_id)
        session_workspace = Path(session_workspace).resolve()
        session_share = session_workspace / ".share"
        return sync_tree_into_share(share_dir, session_share)

    def ensure_session_share_link(self, software_id: int, session_workspace: Path) -> Path:
        """兼容旧调用方：当前语义改为同步复制 share 内容到 session。"""
        return self.sync_share_to_session(software_id, session_workspace)

    def sync_share_from_session(self, software_id: int, session_workspace: Path) -> None:
        """将 session workspace/.share 的内容同步回 factory share 目录。"""
        share_dir = self.ensure_factory_share_dir(software_id)
        session_workspace = Path(session_workspace).resolve()
        session_share = session_workspace / ".share"
        sync_tree_from_share(session_share, share_dir)

    def list_for_user(self, user_id: str) -> list[SoftwareFactorySoftware]:
        with self._sessionmaker() as s:
            software_rows = s.execute(
                sa.select(*_SOFTWARE_COLUMNS)
                .where(SoftwareRow.user_id == user_id)
                .order_by(SoftwareRow.created_at.desc(), SoftwareRow.id.desc())
            ).all()
        return [self._build_software_from_row(row) for row in software_rows]

    def get_for_user(self, software_id: int, *, user_id: str) -> SoftwareFactorySoftware | None:
        with self._sessionmaker() as s:
            row = s.execute(
                sa.select(*_SOFTWARE_COLUMNS).where(
                    SoftwareRow.id == software_id, SoftwareRow.user_id == user_id
                )
            ).first()
        if row is None:
            return None
        return self._build_software_from_row(row)

    def update_for_user(
        self, software_id: int, *, user_id: str, name: str | None = None, description: str | None = None,
    ) -> bool:
        values: dict[str, object] = {"updated_at": _now_iso()}
        if name is not None:
            values["name"] = name
        if description is not None:
            values["description"] = description
        with self._lock, self._sessionmaker() as s:
            result = s.execute(
                sa.update(SoftwareRow)
                .where(SoftwareRow.id == software_id, SoftwareRow.user_id == user_id)
                .values(**values)
            )
            s.commit()
            return db.rowcount(result) > 0

    def delete_for_user(self, software_id: int, *, user_id: str) -> bool:
        with self._lock, self._sessionmaker() as s:
            result = s.execute(
                sa.delete(SoftwareRow).where(SoftwareRow.id == software_id, SoftwareRow.user_id == user_id)
            )
            s.commit()
            return db.rowcount(result) > 0

    def create(
        self,
        *,
        user_id: str,
        name: str,
        description: str,
    ) -> SoftwareFactorySoftware:
        now = _now_iso()
        with self._lock, self._sessionmaker() as s:
            result = s.execute(
                sa.insert(SoftwareRow).values(
                    user_id=user_id,
                    name=name,
                    description=description,
                    issue_session_id=None,
                    created_at=now,
                    updated_at=now,
                )
            )
            software_id = int(db.inserted_pk(result)[0])
            row = s.execute(
                sa.select(*_SOFTWARE_COLUMNS).where(
                    SoftwareRow.id == software_id, SoftwareRow.user_id == user_id
                )
            ).first()
            s.commit()
        if row is None:
            raise RuntimeError("software creation failed")
        return self._build_software_from_row(row)

    def bind_issue_session(
        self,
        software_id: int,
        *,
        user_id: str,
        session_id: str,
    ) -> SoftwareFactorySoftware | None:
        now = _now_iso()
        with self._lock, self._sessionmaker() as s:
            result = s.execute(
                sa.update(SoftwareRow)
                .where(SoftwareRow.id == software_id, SoftwareRow.user_id == user_id)
                .values(issue_session_id=session_id, updated_at=now)
            )
            if db.rowcount(result) <= 0:
                return None
            s.commit()
        return self.get_for_user(software_id, user_id=user_id)

    def find_software_id_by_session(self, session_id: str) -> int | None:
        """通过 session_id 反查 software_id（查 topic_module、issue_session）。"""
        with self._sessionmaker() as s:
            row = s.execute(
                sa.select(TopicModuleRow.software_id)
                .where(TopicModuleRow.session_id == session_id)
                .limit(1)
            ).first()
            if row:
                return int(row[0])
            row = s.execute(
                sa.select(SoftwareRow.id).where(SoftwareRow.issue_session_id == session_id).limit(1)
            ).first()
            if row:
                return int(row[0])
        return None

    def mark_output_by_session(self, session_id: str) -> None:
        """产物提交：首次写 first_output，后续写 artifact_submitted。"""
        now = _now_iso()
        with self._lock, self._sessionmaker() as s:
            stmt = sa.select(
                TopicModuleRow.software_id,
                TopicModuleRow.topic_key,
                TopicModuleRow.module_key,
                TopicModuleRow.sub_key,
                TopicModuleRow.timeline_json,
            ).where(TopicModuleRow.session_id == session_id)
            if db.is_postgresql(s):
                stmt = stmt.with_for_update()
            rows = s.execute(stmt).all()
            for row in rows:
                timeline_json = str(row[4]) if row[4] else "[]"
                try:
                    events = json.loads(timeline_json)
                    if not isinstance(events, list):
                        events = []
                except Exception:
                    events = []
                has_any_output = any(
                    isinstance(e, dict) and str(e.get("status", "")) in _OUTPUT_STATUSES
                    for e in events
                )
                current_round = get_current_round(timeline_json)
                new_status = "artifact_submitted" if has_any_output else "first_output"
                events.append({"status": new_status, "at": now, "round": current_round})
                s.execute(
                    sa.update(TopicModuleRow)
                    .where(
                        TopicModuleRow.software_id == row[0],
                        TopicModuleRow.topic_key == row[1],
                        TopicModuleRow.module_key == row[2],
                        TopicModuleRow.sub_key == row[3],
                    )
                    .values(timeline_json=json.dumps(events, ensure_ascii=False), updated_at=now)
                )
            s.commit()

    # 向后兼容别名
    mark_first_output_by_session = mark_output_by_session

    def mark_in_progress_by_session(self, session_id: str) -> None:
        """将 not_started 状态的模块标记为 in_progress。"""
        now = _now_iso()
        with self._lock, self._sessionmaker() as s:
            stmt = sa.select(
                TopicModuleRow.software_id,
                TopicModuleRow.topic_key,
                TopicModuleRow.module_key,
                TopicModuleRow.sub_key,
                TopicModuleRow.session_id,
                TopicModuleRow.timeline_json,
            ).where(TopicModuleRow.session_id == session_id)
            if db.is_postgresql(s):
                stmt = stmt.with_for_update()
            rows = s.execute(stmt).all()
            for row in rows:
                timeline_json = str(row[5]) if row[5] else "[]"
                current = get_current_module_status(timeline_json, str(row[4]) if row[4] else None)
                if current != "not_started":
                    continue
                try:
                    events = json.loads(timeline_json)
                    if not isinstance(events, list):
                        events = []
                except Exception:
                    events = []
                events.append({"status": "in_progress", "at": now, "round": 1})
                s.execute(
                    sa.update(TopicModuleRow)
                    .where(
                        TopicModuleRow.software_id == row[0],
                        TopicModuleRow.topic_key == row[1],
                        TopicModuleRow.module_key == row[2],
                        TopicModuleRow.sub_key == row[3],
                    )
                    .values(timeline_json=json.dumps(events, ensure_ascii=False), updated_at=now)
                )
            s.commit()

    def update_topic_module_status(
        self,
        software_id: int,
        *,
        user_id: str,
        topic_key: str,
        module_key: str,
        sub_key: str = "default",
        new_status: str,
    ) -> SoftwareFactoryTopicModule | None:
        """带状态机校验的状态转换。"""
        now = _now_iso()
        with self._lock, self._sessionmaker() as s:
            owner = s.execute(
                sa.select(SoftwareRow.id).where(
                    SoftwareRow.id == software_id, SoftwareRow.user_id == user_id
                )
            ).first()
            if owner is None:
                return None
            stmt = sa.select(TopicModuleRow.session_id, TopicModuleRow.timeline_json).where(
                TopicModuleRow.software_id == software_id,
                TopicModuleRow.topic_key == topic_key,
                TopicModuleRow.module_key == module_key,
                TopicModuleRow.sub_key == sub_key,
            )
            if db.is_postgresql(s):
                stmt = stmt.with_for_update()
            row = s.execute(stmt).first()
            if row is None:
                return None
            session_id = str(row[0]) if row[0] else None
            timeline_json = str(row[1]) if row[1] else "[]"
            current = get_current_module_status(timeline_json, session_id)
            if new_status not in _VALID_TRANSITIONS.get(current, set()):
                raise ValueError(f"invalid_transition:{current}->{new_status}")
            try:
                events = json.loads(timeline_json)
                if not isinstance(events, list):
                    events = []
            except Exception:
                events = []
            current_round = get_current_round(timeline_json)
            next_round = current_round
            if new_status == "in_progress" and current in ("in_review", "completed"):
                next_round = current_round + 1
            events.append({"status": new_status, "at": now, "round": next_round})
            s.execute(
                sa.update(TopicModuleRow)
                .where(
                    TopicModuleRow.software_id == software_id,
                    TopicModuleRow.topic_key == topic_key,
                    TopicModuleRow.module_key == module_key,
                    TopicModuleRow.sub_key == sub_key,
                )
                .values(timeline_json=json.dumps(events, ensure_ascii=False), updated_at=now)
            )
            s.execute(
                sa.update(SoftwareRow).where(SoftwareRow.id == software_id).values(updated_at=now)
            )
            updated = s.execute(
                _topic_module_join_stmt(software_id).where(
                    TopicModuleRow.topic_key == topic_key,
                    TopicModuleRow.module_key == module_key,
                    TopicModuleRow.sub_key == sub_key,
                )
            ).first()
            s.commit()
        if updated is None:
            return None
        return self._topic_module_row_to_record(updated)

    def import_topic_module(
        self,
        software_id: int,
        *,
        topic_key: str,
        module_key: str,
        module_name: str,
        required: bool,
        enabled: bool,
        order_index: int,
        session_id: str | None,
        sub_key: str = "default",
        label: str = "",
        opt: str = "{}",
        assignee_name: str | None = None,
        assignee_type: str | None = None,
        timeline_json: str = "[]",
    ) -> None:
        """导入时直接写入 topic_module 行，保留原始 timeline_json。"""
        now = _now_iso()
        with self._lock, self._sessionmaker() as s:
            stmt = db.dialect_insert(s)(TopicModuleRow).values(
                software_id=software_id,
                topic_key=topic_key,
                module_key=module_key,
                module_name=module_name,
                required=required,
                enabled=enabled,
                order_index=order_index,
                session_id=session_id,
                sub_key=sub_key,
                label=label,
                opt=opt,
                assignee_name=assignee_name,
                assignee_type=assignee_type,
                timeline_json=timeline_json,
                created_at=now,
                updated_at=now,
            )
            stmt = stmt.on_conflict_do_update(
                index_elements=["software_id", "topic_key", "module_key", "sub_key"],
                set_={
                    "module_name": stmt.excluded.module_name,
                    "required": stmt.excluded.required,
                    "enabled": stmt.excluded.enabled,
                    "order_index": stmt.excluded.order_index,
                    "session_id": stmt.excluded.session_id,
                    "label": stmt.excluded.label,
                    "opt": stmt.excluded.opt,
                    "assignee_name": stmt.excluded.assignee_name,
                    "assignee_type": stmt.excluded.assignee_type,
                    "timeline_json": stmt.excluded.timeline_json,
                    "created_at": stmt.excluded.created_at,
                    "updated_at": stmt.excluded.updated_at,
                },
            )
            s.execute(stmt)
            s.commit()

    def import_shared_file(
        self,
        software_id: int,
        *,
        module_key: str,
        module_name: str,
        session_id: str,
        file_path: str,
        file_name: str,
    ) -> None:
        """导入时直接写入 shared_file 记录。"""
        now = _now_iso()
        with self._lock, self._sessionmaker() as s:
            stmt = db.dialect_insert(s)(SharedFileRow).values(
                software_id=software_id,
                module_key=module_key,
                module_name=module_name,
                session_id=session_id,
                file_path=file_path,
                file_name=file_name,
                created_at=now,
                updated_at=now,
            )
            stmt = stmt.on_conflict_do_update(
                index_elements=["software_id", "module_key", "file_path"],
                set_={
                    "module_name": stmt.excluded.module_name,
                    "session_id": stmt.excluded.session_id,
                    "file_name": stmt.excluded.file_name,
                    "created_at": stmt.excluded.created_at,
                    "updated_at": stmt.excluded.updated_at,
                },
            )
            s.execute(stmt)
            s.commit()

    def list_shared_files_for_user(
        self,
        software_id: int,
        *,
        user_id: str,
    ) -> list[SoftwareFactorySharedFile]:
        with self._sessionmaker() as s:
            owner = s.execute(
                sa.select(SoftwareRow.id).where(
                    SoftwareRow.id == software_id, SoftwareRow.user_id == user_id
                )
            ).first()
            if owner is None:
                return []
            rows = s.execute(
                sa.select(*_SHARED_FILE_COLUMNS)
                .where(SharedFileRow.software_id == software_id)
                .order_by(SharedFileRow.updated_at.desc(), SharedFileRow.id.desc())
            ).all()
        return [self._shared_row_to_record(row) for row in rows]

    def create_or_update_shared_file(
        self,
        software_id: int,
        *,
        user_id: str,
        module_key: str,
        session_id: str,
        file_path: str,
        file_name: str,
    ) -> SoftwareFactorySharedFile:
        now = _now_iso()
        with self._lock, self._sessionmaker() as s:
            owner = s.execute(
                sa.select(SoftwareRow.id).where(
                    SoftwareRow.id == software_id, SoftwareRow.user_id == user_id
                )
            ).first()
            if owner is None:
                raise ValueError("software_not_found")
            module_row = s.execute(
                sa.select(TopicModuleRow.module_name)
                .where(
                    TopicModuleRow.software_id == software_id,
                    TopicModuleRow.module_key == module_key,
                    TopicModuleRow.session_id == session_id,
                )
                .limit(1)
            ).first()
            if module_row is None:
                raise ValueError("module_not_found")
            module_name = str(module_row[0])

            stmt = db.dialect_insert(s)(SharedFileRow).values(
                software_id=software_id,
                module_key=module_key,
                module_name=module_name,
                session_id=session_id,
                file_path=file_path,
                file_name=file_name,
                created_at=now,
                updated_at=now,
            )
            stmt = stmt.on_conflict_do_update(
                index_elements=["software_id", "module_key", "file_path"],
                set_={
                    "module_name": stmt.excluded.module_name,
                    "session_id": stmt.excluded.session_id,
                    "file_name": stmt.excluded.file_name,
                    "updated_at": stmt.excluded.updated_at,
                },
            )
            s.execute(stmt)
            row = s.execute(
                sa.select(*_SHARED_FILE_COLUMNS).where(
                    SharedFileRow.software_id == software_id,
                    SharedFileRow.module_key == module_key,
                    SharedFileRow.file_path == file_path,
                )
            ).first()
            s.commit()
        if row is None:
            raise RuntimeError("shared_file_upsert_failed")
        return self._shared_row_to_record(row)

    def list_topics_for_user(
        self,
        software_id: int,
        *,
        user_id: str,
    ) -> list[SoftwareFactoryTopic]:
        with self._sessionmaker() as s:
            owner = s.execute(
                sa.select(SoftwareRow.id).where(
                    SoftwareRow.id == software_id, SoftwareRow.user_id == user_id
                )
            ).first()
            if owner is None:
                return []
            rows = s.execute(
                sa.select(*_TOPIC_COLUMNS)
                .where(TopicRow.software_id == software_id)
                .order_by(TopicRow.order_index.asc(), TopicRow.id.asc())
            ).all()
        return [self._topic_row_to_record(row) for row in rows]

    def replace_topics_for_user(
        self,
        software_id: int,
        *,
        user_id: str,
        topics: list[tuple[str, str, str]],
    ) -> list[SoftwareFactoryTopic]:
        now = _now_iso()
        with self._lock, self._sessionmaker() as s:
            owner = s.execute(
                sa.select(SoftwareRow.id).where(
                    SoftwareRow.id == software_id, SoftwareRow.user_id == user_id
                )
            ).first()
            if owner is None:
                return []
            existing_rows = s.execute(
                sa.select(TopicRow.topic_key, TopicRow.title, TopicRow.description).where(
                    TopicRow.software_id == software_id
                )
            ).all()
            existing_by_key: dict[str, tuple[str, str]] = {
                str(row[0]): (str(row[1]), str(row[2]) if row[2] else "") for row in existing_rows
            }
            existing_keys = set(existing_by_key.keys())
            used_source_keys: set[str] = set()
            move_pairs: list[tuple[str, str]] = []

            # 内容优先对齐：若 key 不存在但 title+description 对齐，则迁移旧 key 的模块数据到新 key。
            for topic_key, title, description in topics:
                if topic_key in existing_keys:
                    used_source_keys.add(topic_key)
                    continue
                matched_source: str | None = None
                for old_key, old_content in existing_by_key.items():
                    if old_key in used_source_keys:
                        continue
                    if old_content == (title, description):
                        matched_source = old_key
                        break
                if matched_source is not None:
                    used_source_keys.add(matched_source)
                    move_pairs.append((matched_source, topic_key))

            for old_topic_key, new_topic_key in move_pairs:
                old_topic_row = s.execute(
                    sa.select(
                        TopicRow.title,
                        TopicRow.description,
                        TopicRow.order_index,
                        TopicRow.created_at,
                        TopicRow.updated_at,
                    ).where(TopicRow.software_id == software_id, TopicRow.topic_key == old_topic_key)
                ).first()
                if old_topic_row is not None:
                    title_, description_, order_index_, created_at_, updated_at_ = old_topic_row
                    topic_insert = db.dialect_insert(s)(TopicRow).values(
                        software_id=software_id,
                        topic_key=new_topic_key,
                        title=title_,
                        description=description_,
                        order_index=order_index_,
                        created_at=created_at_,
                        updated_at=updated_at_,
                    ).on_conflict_do_nothing(index_elements=["software_id", "topic_key"])
                    s.execute(topic_insert)

                module_rows = s.execute(
                    sa.select(
                        TopicModuleRow.module_key,
                        TopicModuleRow.module_name,
                        TopicModuleRow.required,
                        TopicModuleRow.enabled,
                        TopicModuleRow.order_index,
                        TopicModuleRow.session_id,
                        TopicModuleRow.sub_key,
                        TopicModuleRow.label,
                        TopicModuleRow.opt,
                        TopicModuleRow.assignee_name,
                        TopicModuleRow.assignee_type,
                        TopicModuleRow.timeline_json,
                        TopicModuleRow.created_at,
                        TopicModuleRow.updated_at,
                    ).where(
                        TopicModuleRow.software_id == software_id,
                        TopicModuleRow.topic_key == old_topic_key,
                    )
                ).all()
                for mrow in module_rows:
                    (
                        module_key,
                        module_name,
                        required,
                        enabled,
                        order_index,
                        session_id_,
                        sub_key_,
                        label_,
                        opt_,
                        assignee_name_,
                        assignee_type_,
                        timeline_json_,
                        created_at_m,
                        updated_at_m,
                    ) = mrow
                    module_insert = db.dialect_insert(s)(TopicModuleRow).values(
                        software_id=software_id,
                        topic_key=new_topic_key,
                        module_key=module_key,
                        module_name=module_name,
                        required=required,
                        enabled=enabled,
                        order_index=order_index,
                        session_id=session_id_,
                        sub_key=sub_key_,
                        label=label_,
                        opt=opt_,
                        assignee_name=assignee_name_,
                        assignee_type=assignee_type_,
                        timeline_json=timeline_json_,
                        created_at=created_at_m,
                        updated_at=updated_at_m,
                    )
                    module_insert = module_insert.on_conflict_do_update(
                        index_elements=["software_id", "topic_key", "module_key", "sub_key"],
                        set_={
                            "module_name": module_insert.excluded.module_name,
                            "required": module_insert.excluded.required,
                            "enabled": module_insert.excluded.enabled,
                            "order_index": module_insert.excluded.order_index,
                            "session_id": module_insert.excluded.session_id,
                            "label": module_insert.excluded.label,
                            "opt": module_insert.excluded.opt,
                            "assignee_name": module_insert.excluded.assignee_name,
                            "assignee_type": module_insert.excluded.assignee_type,
                            "timeline_json": module_insert.excluded.timeline_json,
                            "updated_at": module_insert.excluded.updated_at,
                        },
                    )
                    s.execute(module_insert)

                s.execute(
                    sa.delete(TopicModuleRow).where(
                        TopicModuleRow.software_id == software_id,
                        TopicModuleRow.topic_key == old_topic_key,
                    )
                )
                s.execute(
                    sa.delete(TopicRow).where(
                        TopicRow.software_id == software_id, TopicRow.topic_key == old_topic_key
                    )
                )

            incoming_topic_key_set = {topic_key for topic_key, _title, _desc in topics}
            removed_topic_keys = (existing_keys - incoming_topic_key_set) - {
                old_topic_key for old_topic_key, _new_topic_key in move_pairs
            }
            if removed_topic_keys:
                s.execute(
                    sa.delete(TopicModuleRow).where(
                        TopicModuleRow.software_id == software_id,
                        TopicModuleRow.topic_key.in_(removed_topic_keys),
                    )
                )
                s.execute(
                    sa.delete(TopicRow).where(
                        TopicRow.software_id == software_id,
                        TopicRow.topic_key.in_(removed_topic_keys),
                    )
                )

            for index, (topic_key, title, description) in enumerate(topics):
                topic_stmt = db.dialect_insert(s)(TopicRow).values(
                    software_id=software_id,
                    topic_key=topic_key,
                    title=title,
                    description=description,
                    order_index=index,
                    created_at=now,
                    updated_at=now,
                )
                topic_stmt = topic_stmt.on_conflict_do_update(
                    index_elements=["software_id", "topic_key"],
                    set_={
                        "title": topic_stmt.excluded.title,
                        "description": topic_stmt.excluded.description,
                        "order_index": topic_stmt.excluded.order_index,
                        "updated_at": topic_stmt.excluded.updated_at,
                    },
                )
                s.execute(topic_stmt)

                for blueprint in self._module_blueprints:
                    blueprint_stmt = db.dialect_insert(s)(TopicModuleRow).values(
                        software_id=software_id,
                        topic_key=topic_key,
                        module_key=blueprint.key,
                        module_name=blueprint.name,
                        required=blueprint.required,
                        enabled=True,
                        order_index=blueprint.order_index,
                        session_id=None,
                        sub_key="default",
                        label="",
                        opt="{}",
                        assignee_name=None,
                        assignee_type=None,
                        timeline_json="[]",
                        created_at=now,
                        updated_at=now,
                    ).on_conflict_do_nothing(
                        index_elements=["software_id", "topic_key", "module_key", "sub_key"]
                    )
                    s.execute(blueprint_stmt)

            s.execute(
                sa.update(SoftwareRow)
                .where(SoftwareRow.id == software_id, SoftwareRow.user_id == user_id)
                .values(updated_at=now)
            )
            rows = s.execute(
                sa.select(*_TOPIC_COLUMNS)
                .where(TopicRow.software_id == software_id)
                .order_by(TopicRow.order_index.asc(), TopicRow.id.asc())
            ).all()
            s.commit()
        return [self._topic_row_to_record(row) for row in rows]

    def list_topic_modules_for_user(
        self,
        software_id: int,
        *,
        user_id: str,
    ) -> list[SoftwareFactoryTopicModule]:
        with self._sessionmaker() as s:
            owner = s.execute(
                sa.select(SoftwareRow.id).where(
                    SoftwareRow.id == software_id, SoftwareRow.user_id == user_id
                )
            ).first()
            if owner is None:
                return []
            rows = s.execute(_topic_module_join_stmt(software_id)).all()
        return [self._topic_module_row_to_record(row) for row in rows]

    def bind_topic_module_session(
        self,
        software_id: int,
        *,
        user_id: str,
        topic_key: str,
        module_key: str,
        session_id: str,
        sub_key: str = "default",
        label: str = "",
        opt: str = "{}",
        assignee_name: str | None = None,
        assignee_type: str | None = None,
    ) -> SoftwareFactorySoftware | None:
        now = _now_iso()
        timeline_events = [{"status": "not_started", "at": now, "round": 1}]
        timeline_str = json.dumps(timeline_events, ensure_ascii=False)
        with self._lock, self._sessionmaker() as s:
            owner = s.execute(
                sa.select(SoftwareRow.id).where(
                    SoftwareRow.id == software_id, SoftwareRow.user_id == user_id
                )
            ).first()
            if owner is None:
                return None
            if module_key == "coding" and sub_key != "default":
                # coding 模块：INSERT 新行（1:N）
                s.execute(
                    sa.insert(TopicModuleRow).values(
                        software_id=software_id,
                        topic_key=topic_key,
                        module_key="coding",
                        module_name="代码开发模块",
                        required=False,
                        enabled=True,
                        order_index=5,
                        session_id=session_id,
                        sub_key=sub_key,
                        label=label,
                        opt=opt,
                        assignee_name=assignee_name,
                        assignee_type=assignee_type,
                        timeline_json=timeline_str,
                        created_at=now,
                        updated_at=now,
                    )
                )
            else:
                # 其他模块：UPDATE 已有行（1:1）
                stmt = sa.select(TopicModuleRow.timeline_json).where(
                    TopicModuleRow.software_id == software_id,
                    TopicModuleRow.topic_key == topic_key,
                    TopicModuleRow.module_key == module_key,
                    TopicModuleRow.sub_key == sub_key,
                )
                if db.is_postgresql(s):
                    stmt = stmt.with_for_update()
                row = s.execute(stmt).first()
                if row is None:
                    return None
                existing_timeline = str(row[0]) if row[0] else "[]"
                try:
                    events = json.loads(existing_timeline)
                    if not isinstance(events, list):
                        events = []
                except Exception:
                    events = []
                events.append({"status": "in_progress", "at": now, "round": 1})
                result = s.execute(
                    sa.update(TopicModuleRow)
                    .where(
                        TopicModuleRow.software_id == software_id,
                        TopicModuleRow.topic_key == topic_key,
                        TopicModuleRow.module_key == module_key,
                        TopicModuleRow.sub_key == sub_key,
                    )
                    .values(
                        session_id=session_id,
                        label=label,
                        opt=opt,
                        assignee_name=assignee_name,
                        assignee_type=assignee_type,
                        timeline_json=json.dumps(events, ensure_ascii=False),
                        updated_at=now,
                    )
                )
                if db.rowcount(result) <= 0:
                    return None
            s.execute(
                sa.update(SoftwareRow)
                .where(SoftwareRow.id == software_id, SoftwareRow.user_id == user_id)
                .values(updated_at=now)
            )
            s.commit()
        return self.get_for_user(software_id, user_id=user_id)

    def _build_software_from_row(self, row: Any) -> SoftwareFactorySoftware:
        software_id = int(row[0])
        with self._sessionmaker() as s:
            topic_module_rows = s.execute(_topic_module_join_stmt(software_id)).all()
        return SoftwareFactorySoftware(
            id=software_id,
            user_id=str(row[1]),
            name=str(row[2]),
            description=str(row[3]),
            issue_session_id=str(row[4]) if row[4] else None,
            created_at=str(row[5]),
            updated_at=str(row[6]),
            topic_modules=[self._topic_module_row_to_record(r) for r in topic_module_rows],
        )

    def _shared_row_to_record(self, row: Any) -> SoftwareFactorySharedFile:
        return shared_row_to_record(row)

    def _topic_row_to_record(self, row: Any) -> SoftwareFactoryTopic:
        return topic_row_to_record(row)

    def _topic_module_row_to_record(self, row: Any) -> SoftwareFactoryTopicModule:
        return topic_module_row_to_record(row)
