from __future__ import annotations

import json
import os
import sqlite3
from pathlib import Path

from models.demo import DemoItemEntity

DEFAULT_DB_PATH = Path(__file__).resolve().parent.parent / "data" / "demo.sqlite3"


class DemoRepository:
    """SQLite 仓储层：负责 demo 数据持久化。"""

    def __init__(self, db_path: str | None = None) -> None:
        configured_path = db_path or os.getenv("DEMO_DB_PATH")
        self._db_path = Path(configured_path) if configured_path else DEFAULT_DB_PATH
        self._db_path.parent.mkdir(parents=True, exist_ok=True)
        self._initialize()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self._db_path)
        conn.row_factory = sqlite3.Row
        return conn

    def _initialize(self) -> None:
        with self._connect() as conn:
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS demo_items (
                    id INTEGER PRIMARY KEY,
                    title TEXT NOT NULL,
                    summary TEXT NOT NULL DEFAULT '',
                    category TEXT NOT NULL DEFAULT 'general',
                    details TEXT NOT NULL DEFAULT '{}'
                )
                """
            )
            conn.commit()

        if self.list_items():
            return

        self.seed_defaults()

    def seed_defaults(self) -> None:
        defaults = [
            DemoItemEntity(
                id=1,
                title="流程巡检",
                summary="展示一次标准巡检流程",
                category="ops",
                details={"step_count": 4},
            ),
            DemoItemEntity(
                id=2,
                title="风险提示",
                summary="展示业务异常提示模板",
                category="risk",
                details={"severity": "medium"},
            ),
        ]

        with self._connect() as conn:
            conn.executemany(
                """
                INSERT OR REPLACE INTO demo_items (id, title, summary, category, details)
                VALUES (:id, :title, :summary, :category, :details)
                """,
                [
                    {
                        "id": item.id,
                        "title": item.title,
                        "summary": item.summary,
                        "category": item.category,
                        "details": json.dumps(item.details, ensure_ascii=False),
                    }
                    for item in defaults
                ],
            )
            conn.commit()

    def list_items(self) -> list[DemoItemEntity]:
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT id, title, summary, category, details FROM demo_items ORDER BY id"
            ).fetchall()
        return [self._row_to_entity(row) for row in rows]

    def get_item(self, item_id: int) -> DemoItemEntity | None:
        with self._connect() as conn:
            row = conn.execute(
                "SELECT id, title, summary, category, details FROM demo_items WHERE id = ?",
                (item_id,),
            ).fetchone()
        if row is None:
            return None
        return self._row_to_entity(row)

    def create_item(self, entity: DemoItemEntity) -> DemoItemEntity:
        with self._connect() as conn:
            cursor = conn.execute(
                """
                INSERT INTO demo_items (title, summary, category, details)
                VALUES (?, ?, ?, ?)
                """,
                (
                    entity.title,
                    entity.summary,
                    entity.category,
                    json.dumps(entity.details, ensure_ascii=False),
                ),
            )
            conn.commit()
            new_id = cursor.lastrowid

        return DemoItemEntity(
            id=int(new_id),
            title=entity.title,
            summary=entity.summary,
            category=entity.category,
            details=entity.details,
        )

    @staticmethod
    def _row_to_entity(row: sqlite3.Row) -> DemoItemEntity:
        return DemoItemEntity(
            id=row["id"],
            title=row["title"],
            summary=row["summary"],
            category=row["category"],
            details=json.loads(row["details"]),
        )
