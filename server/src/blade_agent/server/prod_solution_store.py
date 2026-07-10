"""Studio prod_solution and DAG version store — SQLAlchemy ORM 版。"""

from __future__ import annotations

import json
import sqlite3
import threading
import uuid
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import sqlalchemy as sa
from sqlalchemy.orm import Session, sessionmaker
from sqlalchemy.pool import StaticPool

from . import db
from .db_models import Base, ProdSolutionArchitecture, ProdSolutionDag, ProdSolutionRow


@dataclass(frozen=True)
class DagDocument:
    """DSL 格式文档：steps 扁平列表，edges 为前端遗留字段（不再使用）。"""

    steps: list[dict[str, Any]]
    viewport: dict[str, Any] | None


@dataclass(frozen=True)
class ArchitectureDocument:
    """架构文档：节点保存主上级和虚线汇报上级。"""

    nodes: list[dict[str, Any]]
    viewport: dict[str, Any] | None


_PROD_SOLUTION_COLUMNS = (
    ProdSolutionRow.id,
    ProdSolutionRow.name,
    ProdSolutionRow.description,
    ProdSolutionRow.status,
    ProdSolutionRow.current_dag_version,
    ProdSolutionRow.created_by,
    ProdSolutionRow.created_at,
    ProdSolutionRow.updated_at,
    ProdSolutionRow.session_id,
    ProdSolutionRow.ai_assist,
    ProdSolutionRow.flow_session_id,
    ProdSolutionRow.flow_ai_assist,
    ProdSolutionRow.architecture_session_id,
    ProdSolutionRow.architecture_ai_assist,
    ProdSolutionRow.current_architecture_version,
)


class ProdSolutionStore:
    def __init__(self, db_path: Path, conn: sqlite3.Connection | None = None) -> None:
        self._db_path = db_path
        self._write_lock = threading.Lock()
        if conn is not None:
            # 测试专用路径：独立连接注入，与共享 engine 缓存隔离（同 auth.UserDB）。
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
                self._ensure_sqlite_legacy_columns_and_backfill()

    def _session(self) -> Session:
        return self._sessionmaker()

    def _lock_solution_row(self, s: Session, solution_id: str) -> None:
        """PG 下用 SELECT FOR UPDATE 锁住该行，串行化并发的读-改-写（原
        BEGIN IMMEDIATE 在 SQLite 上的作用）；SQLite 靠 self._write_lock(进程内)
        + UNIQUE(prod_solution_id, version) 兜底，不支持 FOR UPDATE 语法。"""
        if db.is_postgresql(s):
            s.execute(
                sa.select(ProdSolutionRow.id).where(ProdSolutionRow.id == solution_id).with_for_update()
            )

    def _ensure_sqlite_legacy_columns_and_backfill(self) -> None:
        """老 SQLite 库：补历史 ALTER 加的列 + 一次性数据回填。仅 SQLite 分支跑；
        PG 是全新库，Alembic baseline 已含全部列，无需回填。"""
        engine = db.get_engine(self._db_path)
        with engine.begin() as conn:
            conn.exec_driver_sql("DROP TABLE IF EXISTS prod_solution_agent_binding_item")
            conn.exec_driver_sql("DROP TABLE IF EXISTS prod_solution_agent_binding")
            for column, decl in (
                ("session_id", "TEXT"),
                ("ai_assist", "INTEGER NOT NULL DEFAULT 0"),
                ("flow_session_id", "TEXT"),
                ("flow_ai_assist", "INTEGER NOT NULL DEFAULT 0"),
                ("architecture_session_id", "TEXT"),
                ("architecture_ai_assist", "INTEGER NOT NULL DEFAULT 0"),
                ("current_architecture_version", "INTEGER NOT NULL DEFAULT 0"),
            ):
                try:
                    conn.exec_driver_sql(f"ALTER TABLE prod_solution ADD COLUMN {column} {decl}")
                except Exception:  # noqa: BLE001 — duplicate column：已存在，忽略
                    pass
            conn.exec_driver_sql(
                """
                UPDATE prod_solution
                SET flow_session_id = COALESCE(flow_session_id, session_id),
                    flow_ai_assist = CASE
                        WHEN flow_ai_assist = 0 AND ai_assist = 1 THEN 1
                        ELSE flow_ai_assist
                    END
                """
            )
            default_architecture_nodes = json.dumps(
                [{"id": "root", "name": "组织", "parent_id": None, "dashed_parent_ids": []}],
                ensure_ascii=False,
            )
            default_viewport = json.dumps({"x": 0, "y": 0, "zoom": 1}, ensure_ascii=False)
            conn.exec_driver_sql(
                """
                INSERT OR IGNORE INTO prod_solution_architecture (
                    prod_solution_id, version, nodes_json, edges_json, viewport_json,
                    change_message, change_type, rollback_from_version, is_published, created_by, created_at
                )
                SELECT id, 1, ?, '[]', ?, '初始化架构', 'save', NULL, 0, created_by, created_at
                FROM prod_solution
                WHERE current_architecture_version = 0
                """,
                (default_architecture_nodes, default_viewport),
            )
            conn.exec_driver_sql(
                "UPDATE prod_solution SET current_architecture_version = 1"
                " WHERE current_architecture_version = 0"
            )

    def list_prod_solutions(self, *, user_id: str) -> list[dict[str, Any]]:
        with self._session() as s:
            rows = s.execute(
                sa.select(*_PROD_SOLUTION_COLUMNS)
                .where(ProdSolutionRow.created_by == user_id)
                .order_by(ProdSolutionRow.updated_at.desc())
            ).all()
        return [self._row_to_prod_solution(row) for row in rows]

    def create_prod_solution(
        self,
        *,
        name: str,
        description: str | None,
        user_id: str,
        session_id: str | None = None,
        ai_assist: bool = False,
        flow_session_id: str | None = None,
        flow_ai_assist: bool | None = None,
        architecture_session_id: str | None = None,
        architecture_ai_assist: bool = False,
    ) -> dict[str, Any]:
        now = datetime.now(timezone.utc).isoformat()
        solution_id = f"ps_{uuid.uuid4().hex[:12]}"
        effective_flow_session_id = flow_session_id or session_id
        effective_flow_ai_assist = ai_assist if flow_ai_assist is None else flow_ai_assist
        with self._session() as s:
            s.execute(
                sa.insert(ProdSolutionRow).values(
                    id=solution_id,
                    name=name.strip(),
                    description=(description or "").strip() or None,
                    status="draft",
                    current_dag_version=0,
                    current_architecture_version=0,
                    created_by=user_id,
                    created_at=now,
                    updated_at=now,
                    session_id=effective_flow_session_id,
                    ai_assist=bool(effective_flow_ai_assist),
                    flow_session_id=effective_flow_session_id,
                    flow_ai_assist=bool(effective_flow_ai_assist),
                    architecture_session_id=architecture_session_id,
                    architecture_ai_assist=bool(architecture_ai_assist),
                )
            )
            s.execute(
                sa.insert(ProdSolutionDag).values(
                    prod_solution_id=solution_id,
                    version=1,
                    nodes_json=json.dumps(
                        [
                            {"id": "start", "type": "start", "name": "开始", "next": ["step1"]},
                            {"id": "step1", "type": "task", "name": "步骤 1", "next": ["end"]},
                            {"id": "end", "type": "end", "name": "结束"},
                        ],
                        ensure_ascii=False,
                    ),
                    edges_json=json.dumps([], ensure_ascii=False),
                    viewport_json=json.dumps({"x": 0, "y": 0, "zoom": 1}, ensure_ascii=False),
                    change_message="初始化方案",
                    change_type="save",
                    rollback_from_version=None,
                    is_published=False,
                    created_by=user_id,
                    created_at=now,
                )
            )
            s.execute(
                sa.update(ProdSolutionRow)
                .where(ProdSolutionRow.id == solution_id)
                .values(current_dag_version=1)
            )
            s.execute(
                sa.insert(ProdSolutionArchitecture).values(
                    prod_solution_id=solution_id,
                    version=1,
                    nodes_json=json.dumps(
                        [{"id": "root", "name": "组织", "parent_id": None, "dashed_parent_ids": []}],
                        ensure_ascii=False,
                    ),
                    edges_json=json.dumps([], ensure_ascii=False),
                    viewport_json=json.dumps({"x": 0, "y": 0, "zoom": 1}, ensure_ascii=False),
                    change_message="初始化架构",
                    change_type="save",
                    rollback_from_version=None,
                    is_published=False,
                    created_by=user_id,
                    created_at=now,
                )
            )
            s.execute(
                sa.update(ProdSolutionRow)
                .where(ProdSolutionRow.id == solution_id)
                .values(current_architecture_version=1)
            )
            s.commit()
        return self.get_prod_solution(solution_id)

    def get_prod_solution(self, solution_id: str, *, user_id: str | None = None) -> dict[str, Any]:
        stmt = sa.select(*_PROD_SOLUTION_COLUMNS).where(ProdSolutionRow.id == solution_id)
        if user_id is not None:
            stmt = stmt.where(ProdSolutionRow.created_by == user_id)
        with self._session() as s:
            row = s.execute(stmt).first()
        if row is None:
            raise KeyError(solution_id)
        return self._row_to_prod_solution(row)

    def update_prod_solution(
        self,
        solution_id: str,
        *,
        user_id: str,
        name: str | None,
        description: str | None,
        status: str | None,
    ) -> dict[str, Any]:
        values: dict[str, Any] = {}
        if name is not None:
            values["name"] = name.strip()
        if description is not None:
            values["description"] = description.strip() or None
        if status is not None:
            values["status"] = status.strip()
        if not values:
            return self.get_prod_solution(solution_id, user_id=user_id)
        values["updated_at"] = datetime.now(timezone.utc).isoformat()
        with self._session() as s:
            result = s.execute(
                sa.update(ProdSolutionRow)
                .where(ProdSolutionRow.id == solution_id, ProdSolutionRow.created_by == user_id)
                .values(**values)
            )
            s.commit()
        if db.rowcount(result) == 0:
            raise KeyError(solution_id)
        return self.get_prod_solution(solution_id, user_id=user_id)

    def delete_prod_solution(self, solution_id: str, *, user_id: str) -> None:
        with self._write_lock, self._session() as s:
            self._lock_solution_row(s, solution_id)
            result = s.execute(
                sa.delete(ProdSolutionRow).where(
                    ProdSolutionRow.id == solution_id, ProdSolutionRow.created_by == user_id
                )
            )
            if db.rowcount(result) == 0:
                s.rollback()
                raise KeyError(solution_id)
            s.execute(
                sa.delete(ProdSolutionDag).where(ProdSolutionDag.prod_solution_id == solution_id)
            )
            s.execute(
                sa.delete(ProdSolutionArchitecture).where(
                    ProdSolutionArchitecture.prod_solution_id == solution_id
                )
            )
            s.commit()

    def get_current_dag(self, solution_id: str) -> dict[str, Any]:
        solution = self.get_prod_solution(solution_id)
        current_version = int(solution["current_dag_version"])
        return self.get_dag_version(solution_id, current_version)

    def save_dag(
        self,
        solution_id: str,
        *,
        base_version: int,
        document: DagDocument,
        message: str | None,
        user_id: str,
    ) -> dict[str, Any]:
        """工作区自动保存：如果最新版本是 workspace 类型则原地更新，否则新建 workspace 版本。"""
        self._validate_document(document)
        now = datetime.now(timezone.utc).isoformat()
        nodes_json = json.dumps(document.steps, ensure_ascii=False)
        edges_json = json.dumps([], ensure_ascii=False)
        viewport_json = json.dumps(document.viewport, ensure_ascii=False)
        with self._write_lock, self._session() as s:
            self._lock_solution_row(s, solution_id)
            row = s.execute(
                sa.select(ProdSolutionRow.current_dag_version).where(ProdSolutionRow.id == solution_id)
            ).first()
            if row is None:
                s.commit()
                raise KeyError(solution_id)
            current_version = int(row[0])
            if base_version != current_version:
                s.commit()
                raise ValueError("version_conflict")
            latest = s.execute(
                sa.select(ProdSolutionDag.version, ProdSolutionDag.change_type).where(
                    ProdSolutionDag.prod_solution_id == solution_id,
                    ProdSolutionDag.version == current_version,
                )
            ).first()
            if latest is not None and str(latest[1]) == "workspace":
                s.execute(
                    sa.update(ProdSolutionDag)
                    .where(
                        ProdSolutionDag.prod_solution_id == solution_id,
                        ProdSolutionDag.version == current_version,
                    )
                    .values(
                        nodes_json=nodes_json,
                        edges_json=edges_json,
                        viewport_json=viewport_json,
                        change_message=message,
                        created_by=user_id,
                        created_at=now,
                    )
                )
                s.execute(
                    sa.update(ProdSolutionRow)
                    .where(ProdSolutionRow.id == solution_id)
                    .values(updated_at=now)
                )
                s.commit()
                return self.get_dag_version(solution_id, current_version)
            next_version = current_version + 1
            s.execute(
                sa.insert(ProdSolutionDag).values(
                    prod_solution_id=solution_id,
                    version=next_version,
                    nodes_json=nodes_json,
                    edges_json=edges_json,
                    viewport_json=viewport_json,
                    change_message=message,
                    change_type="workspace",
                    rollback_from_version=None,
                    is_published=False,
                    created_by=user_id,
                    created_at=now,
                )
            )
            s.execute(
                sa.update(ProdSolutionRow)
                .where(ProdSolutionRow.id == solution_id)
                .values(current_dag_version=next_version, updated_at=now)
            )
            s.commit()
        return self.get_dag_version(solution_id, next_version)

    def publish_dag(
        self,
        solution_id: str,
        *,
        document: DagDocument | None = None,
        version: int | None = None,
        message: str | None,
        user_id: str,
    ) -> dict[str, Any]:
        """发布版本。传 document 时直接用其内容；否则从 version（或当前版本）复制。"""
        if document is not None:
            self._validate_document(document)
        now = datetime.now(timezone.utc).isoformat()
        with self._write_lock, self._session() as s:
            self._lock_solution_row(s, solution_id)
            if document is not None:
                nodes_json = json.dumps(document.steps, ensure_ascii=False)
                edges_json = json.dumps([], ensure_ascii=False)
                viewport_json = json.dumps(document.viewport, ensure_ascii=False)
            else:
                target_version = version
                if target_version is None:
                    row = s.execute(
                        sa.select(ProdSolutionRow.current_dag_version).where(
                            ProdSolutionRow.id == solution_id
                        )
                    ).first()
                    if row is None:
                        s.commit()
                        raise KeyError(solution_id)
                    target_version = int(row[0])
                source = s.execute(
                    sa.select(
                        ProdSolutionDag.nodes_json,
                        ProdSolutionDag.edges_json,
                        ProdSolutionDag.viewport_json,
                    ).where(
                        ProdSolutionDag.prod_solution_id == solution_id,
                        ProdSolutionDag.version == target_version,
                    )
                ).first()
                if source is None:
                    s.commit()
                    raise KeyError(f"{solution_id}:{target_version}")
                nodes_json, edges_json, viewport_json = str(source[0]), str(source[1]), str(source[2])
            current_row = s.execute(
                sa.select(ProdSolutionRow.current_dag_version).where(ProdSolutionRow.id == solution_id)
            ).first()
            if current_row is None:
                s.commit()
                raise KeyError(solution_id)
            next_version = int(current_row[0]) + 1
            s.execute(
                sa.update(ProdSolutionDag)
                .where(ProdSolutionDag.prod_solution_id == solution_id)
                .values(is_published=False)
            )
            s.execute(
                sa.insert(ProdSolutionDag).values(
                    prod_solution_id=solution_id,
                    version=next_version,
                    nodes_json=nodes_json,
                    edges_json=edges_json,
                    viewport_json=viewport_json,
                    change_message=message or "发布",
                    change_type="publish",
                    rollback_from_version=None,
                    is_published=True,
                    created_by=user_id,
                    created_at=now,
                )
            )
            s.execute(
                sa.update(ProdSolutionRow)
                .where(ProdSolutionRow.id == solution_id)
                .values(current_dag_version=next_version, updated_at=now, status="published")
            )
            s.commit()
        return self.get_dag_version(solution_id, next_version)

    def validate_dag(self, document: DagDocument) -> dict[str, Any]:
        errors = self._collect_validation_errors(document)
        return {"ok": not errors, "errors": errors}

    def list_versions(self, solution_id: str) -> list[dict[str, Any]]:
        return self._list_document_versions(solution_id, model=ProdSolutionDag)

    def delete_dag_version(self, solution_id: str, version: int) -> None:
        self._delete_document_version(
            solution_id, version, model=ProdSolutionDag, current_key="current_dag_version"
        )

    def get_dag_version(self, solution_id: str, version: int) -> dict[str, Any]:
        row = self._get_document_version_row(solution_id, version, model=ProdSolutionDag)
        return {
            "solution_id": solution_id,
            "version": int(row[0]),
            "steps": json.loads(str(row[1])),
            "viewport": json.loads(str(row[3])) if row[3] else None,
            "created_at": str(row[4]),
            "created_by": str(row[5]),
            "message": str(row[6]) if row[6] is not None else None,
            "change_type": str(row[7]),
            "rollback_from_version": int(row[8]) if row[8] is not None else None,
            "is_published": bool(row[9]),
        }

    def rollback(
        self,
        solution_id: str,
        *,
        from_version: int,
        message: str | None,
        user_id: str,
    ) -> dict[str, Any]:
        next_version = self._rollback_document_version(
            solution_id,
            from_version=from_version,
            message=message or f"回滚自版本 {from_version}",
            user_id=user_id,
            model=ProdSolutionDag,
            current_column="current_dag_version",
        )
        return self.get_dag_version(solution_id, next_version)

    def get_current_architecture(self, solution_id: str) -> dict[str, Any]:
        solution = self.get_prod_solution(solution_id)
        current_version = int(solution["current_architecture_version"])
        return self.get_architecture_version(solution_id, current_version)

    def save_architecture(
        self,
        solution_id: str,
        *,
        base_version: int,
        document: ArchitectureDocument,
        message: str | None,
        user_id: str,
    ) -> dict[str, Any]:
        self._validate_architecture_document(document)
        now = datetime.now(timezone.utc).isoformat()
        nodes_json = json.dumps(
            self._normalize_architecture_nodes(document.nodes, []), ensure_ascii=False
        )
        edges_json = json.dumps([], ensure_ascii=False)
        viewport_json = json.dumps(document.viewport, ensure_ascii=False)
        with self._write_lock, self._session() as s:
            self._lock_solution_row(s, solution_id)
            row = s.execute(
                sa.select(ProdSolutionRow.current_architecture_version).where(
                    ProdSolutionRow.id == solution_id
                )
            ).first()
            if row is None:
                s.commit()
                raise KeyError(solution_id)
            current_version = int(row[0])
            if base_version != current_version:
                s.commit()
                raise ValueError("version_conflict")
            latest = s.execute(
                sa.select(ProdSolutionArchitecture.version, ProdSolutionArchitecture.change_type).where(
                    ProdSolutionArchitecture.prod_solution_id == solution_id,
                    ProdSolutionArchitecture.version == current_version,
                )
            ).first()
            if latest is not None and str(latest[1]) == "workspace":
                s.execute(
                    sa.update(ProdSolutionArchitecture)
                    .where(
                        ProdSolutionArchitecture.prod_solution_id == solution_id,
                        ProdSolutionArchitecture.version == current_version,
                    )
                    .values(
                        nodes_json=nodes_json,
                        edges_json=edges_json,
                        viewport_json=viewport_json,
                        change_message=message,
                        created_by=user_id,
                        created_at=now,
                    )
                )
                s.execute(
                    sa.update(ProdSolutionRow)
                    .where(ProdSolutionRow.id == solution_id)
                    .values(updated_at=now)
                )
                s.commit()
                return self.get_architecture_version(solution_id, current_version)
            next_version = current_version + 1
            s.execute(
                sa.insert(ProdSolutionArchitecture).values(
                    prod_solution_id=solution_id,
                    version=next_version,
                    nodes_json=nodes_json,
                    edges_json=edges_json,
                    viewport_json=viewport_json,
                    change_message=message,
                    change_type="workspace",
                    rollback_from_version=None,
                    is_published=False,
                    created_by=user_id,
                    created_at=now,
                )
            )
            s.execute(
                sa.update(ProdSolutionRow)
                .where(ProdSolutionRow.id == solution_id)
                .values(current_architecture_version=next_version, updated_at=now)
            )
            s.commit()
        return self.get_architecture_version(solution_id, next_version)

    def publish_architecture(
        self,
        solution_id: str,
        *,
        document: ArchitectureDocument | None = None,
        version: int | None = None,
        message: str | None,
        user_id: str,
    ) -> dict[str, Any]:
        if document is not None:
            self._validate_architecture_document(document)
        now = datetime.now(timezone.utc).isoformat()
        with self._write_lock, self._session() as s:
            self._lock_solution_row(s, solution_id)
            if document is not None:
                nodes_json = json.dumps(
                    self._normalize_architecture_nodes(document.nodes, []), ensure_ascii=False
                )
                edges_json = json.dumps([], ensure_ascii=False)
                viewport_json = json.dumps(document.viewport, ensure_ascii=False)
            else:
                target_version = version
                if target_version is None:
                    row = s.execute(
                        sa.select(ProdSolutionRow.current_architecture_version).where(
                            ProdSolutionRow.id == solution_id
                        )
                    ).first()
                    if row is None:
                        s.commit()
                        raise KeyError(solution_id)
                    target_version = int(row[0])
                source = s.execute(
                    sa.select(
                        ProdSolutionArchitecture.nodes_json,
                        ProdSolutionArchitecture.edges_json,
                        ProdSolutionArchitecture.viewport_json,
                    ).where(
                        ProdSolutionArchitecture.prod_solution_id == solution_id,
                        ProdSolutionArchitecture.version == target_version,
                    )
                ).first()
                if source is None:
                    s.commit()
                    raise KeyError(f"{solution_id}:{target_version}")
                nodes_json, edges_json, viewport_json = str(source[0]), str(source[1]), str(source[2])
            current_row = s.execute(
                sa.select(ProdSolutionRow.current_architecture_version).where(
                    ProdSolutionRow.id == solution_id
                )
            ).first()
            if current_row is None:
                s.commit()
                raise KeyError(solution_id)
            next_version = int(current_row[0]) + 1
            s.execute(
                sa.update(ProdSolutionArchitecture)
                .where(ProdSolutionArchitecture.prod_solution_id == solution_id)
                .values(is_published=False)
            )
            s.execute(
                sa.insert(ProdSolutionArchitecture).values(
                    prod_solution_id=solution_id,
                    version=next_version,
                    nodes_json=nodes_json,
                    edges_json=edges_json,
                    viewport_json=viewport_json,
                    change_message=message or "发布架构",
                    change_type="publish",
                    rollback_from_version=None,
                    is_published=True,
                    created_by=user_id,
                    created_at=now,
                )
            )
            s.execute(
                sa.update(ProdSolutionRow)
                .where(ProdSolutionRow.id == solution_id)
                .values(current_architecture_version=next_version, updated_at=now, status="published")
            )
            s.commit()
        return self.get_architecture_version(solution_id, next_version)

    def validate_architecture(self, document: ArchitectureDocument) -> dict[str, Any]:
        errors = self._collect_architecture_validation_errors(document)
        return {"ok": not errors, "errors": errors}

    def list_architecture_versions(self, solution_id: str) -> list[dict[str, Any]]:
        return self._list_document_versions(solution_id, model=ProdSolutionArchitecture)

    def get_architecture_version(self, solution_id: str, version: int) -> dict[str, Any]:
        row = self._get_document_version_row(solution_id, version, model=ProdSolutionArchitecture)
        nodes = self._normalize_architecture_nodes(
            json.loads(str(row[1])),
            json.loads(str(row[2])) if row[2] else [],
        )
        return {
            "solution_id": solution_id,
            "version": int(row[0]),
            "nodes": nodes,
            "viewport": json.loads(str(row[3])) if row[3] else None,
            "created_at": str(row[4]),
            "created_by": str(row[5]),
            "message": str(row[6]) if row[6] is not None else None,
            "change_type": str(row[7]),
            "rollback_from_version": int(row[8]) if row[8] is not None else None,
            "is_published": bool(row[9]),
        }

    def delete_architecture_version(self, solution_id: str, version: int) -> None:
        self._delete_document_version(
            solution_id,
            version,
            model=ProdSolutionArchitecture,
            current_key="current_architecture_version",
        )

    def rollback_architecture(
        self,
        solution_id: str,
        *,
        from_version: int,
        message: str | None,
        user_id: str,
    ) -> dict[str, Any]:
        next_version = self._rollback_document_version(
            solution_id,
            from_version=from_version,
            message=message or f"回滚架构自版本 {from_version}",
            user_id=user_id,
            model=ProdSolutionArchitecture,
            current_column="current_architecture_version",
        )
        return self.get_architecture_version(solution_id, next_version)

    def _list_document_versions(self, solution_id: str, *, model: type) -> list[dict[str, Any]]:
        self.get_prod_solution(solution_id)
        with self._session() as s:
            rows = s.execute(
                sa.select(
                    model.version,
                    model.created_at,
                    model.created_by,
                    model.change_message,
                    model.change_type,
                    model.rollback_from_version,
                    model.is_published,
                )
                .where(model.prod_solution_id == solution_id)
                .order_by(model.version.desc())
            ).all()
        return [
            {
                "version": int(row[0]),
                "created_at": str(row[1]),
                "created_by": str(row[2]),
                "message": str(row[3]) if row[3] is not None else None,
                "change_type": str(row[4]),
                "rollback_from_version": int(row[5]) if row[5] is not None else None,
                "is_published": bool(row[6]),
            }
            for row in rows
        ]

    def _get_document_version_row(
        self,
        solution_id: str,
        version: int,
        *,
        model: type,
    ) -> Sequence[Any]:
        self.get_prod_solution(solution_id)
        with self._session() as s:
            row = s.execute(
                sa.select(
                    model.version,
                    model.nodes_json,
                    model.edges_json,
                    model.viewport_json,
                    model.created_at,
                    model.created_by,
                    model.change_message,
                    model.change_type,
                    model.rollback_from_version,
                    model.is_published,
                ).where(model.prod_solution_id == solution_id, model.version == version)
            ).first()
        if row is None:
            raise KeyError(f"{solution_id}:{version}")
        return row

    def _delete_document_version(
        self,
        solution_id: str,
        version: int,
        *,
        model: type,
        current_key: str,
    ) -> None:
        solution = self.get_prod_solution(solution_id)
        if int(solution[current_key]) == version:
            raise ValueError("不能删除当前版本")
        with self._session() as s:
            result = s.execute(
                sa.delete(model).where(model.prod_solution_id == solution_id, model.version == version)
            )
            if db.rowcount(result) == 0:
                s.rollback()
                raise KeyError(f"{solution_id}:{version}")
            s.commit()

    def _rollback_document_version(
        self,
        solution_id: str,
        *,
        from_version: int,
        message: str,
        user_id: str,
        model: type,
        current_column: str,
    ) -> int:
        now = datetime.now(timezone.utc).isoformat()
        with self._write_lock, self._session() as s:
            self._lock_solution_row(s, solution_id)
            source = s.execute(
                sa.select(model.nodes_json, model.edges_json, model.viewport_json).where(
                    model.prod_solution_id == solution_id, model.version == from_version
                )
            ).first()
            if source is None:
                s.commit()
                raise KeyError(f"{solution_id}:{from_version}")
            current_col = getattr(ProdSolutionRow, current_column)
            row = s.execute(
                sa.select(current_col).where(ProdSolutionRow.id == solution_id)
            ).first()
            if row is None:
                s.commit()
                raise KeyError(solution_id)
            next_version = int(row[0]) + 1
            s.execute(
                sa.insert(model).values(
                    prod_solution_id=solution_id,
                    version=next_version,
                    nodes_json=str(source[0]),
                    edges_json=str(source[1]),
                    viewport_json=str(source[2]),
                    change_message=message,
                    change_type="rollback",
                    rollback_from_version=from_version,
                    is_published=False,
                    created_by=user_id,
                    created_at=now,
                )
            )
            s.execute(
                sa.update(ProdSolutionRow)
                .where(ProdSolutionRow.id == solution_id)
                .values(**{current_column: next_version, "updated_at": now})
            )
            s.commit()
        return next_version

    @staticmethod
    def _normalize_architecture_nodes(
        nodes: list[dict[str, Any]],
        legacy_edges: list[dict[str, Any]],
    ) -> list[dict[str, Any]]:
        normalized = [dict(node) for node in nodes]
        by_id = {str(node.get("id", "")): node for node in normalized}
        has_relation_fields = any(
            "parent_id" in node or "dashed_parent_ids" in node for node in normalized
        )
        if not has_relation_fields and legacy_edges:
            for edge in legacy_edges:
                source = str(edge.get("from", ""))
                target = str(edge.get("to", ""))
                target_node = by_id.get(target)
                if not source or target_node is None:
                    continue
                if str(edge.get("kind", "")) == "dashed":
                    dashed_parent_ids = list(target_node.get("dashed_parent_ids") or [])
                    if source not in dashed_parent_ids:
                        dashed_parent_ids.append(source)
                    target_node["dashed_parent_ids"] = dashed_parent_ids
                else:
                    target_node["parent_id"] = source
        for node in normalized:
            node.pop("type", None)
            node.setdefault("parent_id", None)
            node.setdefault("dashed_parent_ids", [])
        return normalized

    def update_session_id(self, solution_id: str, session_id: str, *, user_id: str) -> None:
        with self._session() as s:
            result = s.execute(
                sa.update(ProdSolutionRow)
                .where(ProdSolutionRow.id == solution_id, ProdSolutionRow.created_by == user_id)
                .values(session_id=session_id, updated_at=datetime.now(timezone.utc).isoformat())
            )
            if db.rowcount(result) == 0:
                s.rollback()
                raise KeyError(solution_id)
            s.commit()

    def _row_to_prod_solution(self, row: Sequence[Any]) -> dict[str, Any]:
        flow_session_id = str(row[10]) if len(row) > 10 and row[10] is not None else None
        architecture_session_id = str(row[12]) if len(row) > 12 and row[12] is not None else None
        legacy_session_id = str(row[8]) if len(row) > 8 and row[8] is not None else None
        legacy_ai_assist = bool(row[9]) if len(row) > 9 else False
        return {
            "id": str(row[0]),
            "name": str(row[1]),
            "description": str(row[2]) if row[2] is not None else None,
            "status": str(row[3]),
            "current_dag_version": int(row[4]),
            "current_architecture_version": int(row[14]) if len(row) > 14 else 0,
            "created_by": str(row[5]),
            "created_at": str(row[6]),
            "updated_at": str(row[7]),
            "session_id": legacy_session_id or flow_session_id,
            "ai_assist": legacy_ai_assist or (bool(row[11]) if len(row) > 11 else False),
            "flow_session_id": flow_session_id or legacy_session_id,
            "flow_ai_assist": bool(row[11]) if len(row) > 11 else legacy_ai_assist,
            "architecture_session_id": architecture_session_id,
            "architecture_ai_assist": bool(row[13]) if len(row) > 13 else False,
        }

    def _validate_document(self, document: DagDocument) -> None:
        errors = self._collect_validation_errors(document)
        if errors:
            raise ValueError(json.dumps(errors, ensure_ascii=False))

    def _collect_validation_errors(self, document: DagDocument) -> list[dict[str, str]]:
        errors: list[dict[str, str]] = []
        step_ids = [str(step.get("id", "")) for step in document.steps]
        if not step_ids:
            errors.append({"code": "empty_steps", "message": "步骤列表不能为空"})
            return errors

        id_set = set(step_ids)
        if len(id_set) != len(step_ids):
            errors.append({"code": "duplicate_id", "message": "存在重复的步骤 ID"})

        start_count = sum(1 for step in document.steps if str(step.get("type", "")) == "start")
        end_count = sum(1 for step in document.steps if str(step.get("type", "")) == "end")
        if start_count != 1:
            errors.append({"code": "invalid_start_count", "message": "必须有且仅有 1 个开始节点"})
        if end_count < 1:
            errors.append({"code": "missing_end", "message": "至少需要 1 个结束节点"})

        for step in document.steps:
            step_type = str(step.get("type", ""))
            if step_type not in {"start", "end", "task", "parallel", "join", "if", "while"}:
                errors.append({"code": "invalid_type", "message": f"未知步骤类型: {step_type}"})
            # 检查 next 引用
            for ref_id in step.get("next", []):
                if str(ref_id) not in id_set:
                    errors.append(
                        {
                            "code": "ref_missing",
                            "message": f"步骤 {step.get('id')} 的 next 引用了不存在的 ID: {ref_id}",
                        }
                    )

        return errors

    def _validate_architecture_document(self, document: ArchitectureDocument) -> None:
        errors = self._collect_architecture_validation_errors(document)
        if errors:
            raise ValueError(json.dumps(errors, ensure_ascii=False))

    def _collect_architecture_validation_errors(
        self,
        document: ArchitectureDocument,
    ) -> list[dict[str, str]]:
        errors: list[dict[str, str]] = []
        node_ids = [str(node.get("id", "")) for node in document.nodes]
        if not node_ids:
            errors.append({"code": "empty_nodes", "message": "架构至少需要一个根节点"})
            return errors
        if any(not node_id for node_id in node_ids):
            errors.append({"code": "empty_node_id", "message": "节点 ID 不能为空"})
        id_set = set(node_ids)
        if len(id_set) != len(node_ids):
            errors.append({"code": "duplicate_node_id", "message": "存在重复的节点 ID"})

        solid_children: dict[str, list[str]] = {}
        for node in document.nodes:
            node_id = str(node.get("id", ""))
            parent_id_raw = node.get("parent_id")
            parent_id = str(parent_id_raw) if parent_id_raw not in (None, "") else None
            if parent_id is not None:
                if parent_id not in id_set:
                    errors.append({"code": "parent_missing", "message": f"节点 {node_id} 的主上级不存在"})
                elif parent_id == node_id:
                    errors.append({"code": "self_parent", "message": "节点不能把自己设为主上级"})
                else:
                    solid_children.setdefault(parent_id, []).append(node_id)
            dashed_parent_ids = node.get("dashed_parent_ids", [])
            if dashed_parent_ids is None:
                dashed_parent_ids = []
            if not isinstance(dashed_parent_ids, list):
                errors.append(
                    {
                        "code": "invalid_dashed_parent_ids",
                        "message": f"节点 {node_id} 的虚线汇报上级必须是数组",
                    }
                )
                continue
            for ref_id_raw in dashed_parent_ids:
                ref_id = str(ref_id_raw)
                if ref_id not in id_set:
                    errors.append(
                        {"code": "dashed_parent_missing", "message": f"节点 {node_id} 的虚线汇报上级不存在"}
                    )
                if ref_id == node_id:
                    errors.append({"code": "self_dashed_parent", "message": "节点不能虚线汇报给自己"})
                if ref_id == parent_id:
                    errors.append(
                        {
                            "code": "dashed_parent_is_direct_parent",
                            "message": f"节点 {node_id} 的虚线汇报上级不能是直属上级",
                        }
                    )

        roots = [str(node.get("id", "")) for node in document.nodes if node.get("parent_id") in (None, "")]
        if len(roots) != 1:
            errors.append(
                {
                    "code": "invalid_root_count",
                    "message": f"实线主树必须有且仅有一个根节点，当前有 {len(roots)} 个",
                }
            )
        if self._has_solid_cycle(node_ids, solid_children):
            errors.append({"code": "solid_cycle", "message": "实线主树不能形成环"})
        return errors

    @staticmethod
    def _has_solid_cycle(node_ids: list[str], solid_children: dict[str, list[str]]) -> bool:
        visiting: set[str] = set()
        visited: set[str] = set()

        def visit(node_id: str) -> bool:
            if node_id in visiting:
                return True
            if node_id in visited:
                return False
            visiting.add(node_id)
            for child_id in solid_children.get(node_id, []):
                if visit(child_id):
                    return True
            visiting.remove(node_id)
            visited.add(node_id)
            return False

        return any(visit(node_id) for node_id in node_ids)
