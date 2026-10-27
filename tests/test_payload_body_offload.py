"""请求正文改存文件后的行为：库里不再有正文，计数入列，清理出口同步删文件。"""

from __future__ import annotations

import json
from dataclasses import replace
from pathlib import Path

import pytest
import sqlalchemy as sa

from blade_agent.host.db_models import LlmPayload
from blade_agent.host.sessions import PayloadLogStore, PayloadRecord
from blade_agent.host.sessions._payload_bodies import PayloadBodyStore
from tests._helpers.payloads import write_payload_sync, purge_payload_sync
from tests._helpers.payloads import go_payload_store, go_payload_url  # noqa: F401


pytestmark = [pytest.mark.process, pytest.mark.usefixtures("go_payload_store")]


def _record(session_id: str, payload_id: str, messages: int, tools: int) -> PayloadRecord:
    return PayloadRecord(
        id=payload_id,
        session_id=session_id,
        chat_run_id="run-1",
        model="model-a",
        request_body={
            "messages": [{"role": "user", "content": f"m{i}"} for i in range(messages)],
            "tools": [{"name": f"t{i}"} for i in range(tools)],
        },
        started_at="2026-09-10T00:00:00+00:00",
    )


@pytest.fixture
def store(tmp_path: Path) -> PayloadLogStore:
    return PayloadLogStore(tmp_path / ".sessions.db")


def _row(store: PayloadLogStore, payload_id: str):
    with store._sessionmaker() as s:
        return s.execute(
            sa.select(
                LlmPayload.request_body_json,
                LlmPayload.message_count,
                LlmPayload.tools_count,
            ).where(LlmPayload.id == payload_id)
        ).first()


def test_body_lands_in_a_file_and_never_in_the_row(store, tmp_path):
    write_payload_sync(store, _record("s1", "p1", 3, 2), None, 12, None)

    row = _row(store, "p1")
    assert row is not None
    assert row[0] is None
    assert (row[1], row[2]) == (3, 2)

    body_path = tmp_path / ".payloads" / "s1" / "p1.json"
    assert body_path.is_file()
    assert len(json.loads(body_path.read_text("utf-8"))["messages"]) == 3


def test_body_files_sit_outside_every_session_directory(store, tmp_path):
    """会话目录会整个挂进沙盒，正文含 system prompt 和工具定义，不能放进去。"""
    write_payload_sync(store, _record("s1", "p1", 1, 0), None, 1, None)

    assert (tmp_path / ".payloads" / "s1").is_dir()
    assert not (tmp_path / "s1").exists()


def test_list_reads_counts_from_columns_without_touching_bodies(store, tmp_path):
    write_payload_sync(store, _record("s1", "p1", 4, 1), None, 5, None)
    (tmp_path / ".payloads" / "s1" / "p1.json").unlink()

    listed = store.list_payloads("s1")

    assert [(item["message_count"], item["tools_count"]) for item in listed] == [(4, 1)]


def test_detail_reads_the_body_from_its_file(store):
    write_payload_sync(store, _record("s1", "p1", 2, 0), None, 3, None)

    detail = store.get_payload("s1", "p1")

    assert detail is not None
    assert len(detail["request_body"]["messages"]) == 2


def test_detail_falls_back_to_legacy_rows_that_still_carry_their_body(store):
    """老库的正文还在列里，不该因为文件不存在就把历史记录显示成空白。"""
    write_payload_sync(store, _record("s1", "p1", 1, 0), None, 1, None)
    store._bodies.path_for("s1", "p1").unlink(missing_ok=True)
    with store._sessionmaker() as s:
        s.execute(
            sa.update(LlmPayload)
            .where(LlmPayload.id == "p1")
            .values(request_body_json=json.dumps({"messages": [{"role": "user"}]}))
        )
        s.commit()

    detail = store.get_payload("s1", "p1")

    assert detail is not None
    assert len(detail["request_body"]["messages"]) == 1


def test_missing_body_degrades_to_empty_instead_of_raising(store):
    write_payload_sync(store, _record("s1", "p1", 1, 0), None, 1, None)
    store._bodies.path_for("s1", "p1").unlink(missing_ok=True)

    detail = store.get_payload("s1", "p1")

    assert detail is not None and detail["request_body"] == {}


def test_replacing_a_loop_snapshot_drops_the_previous_body_file(store, tmp_path):
    """唯一约束让一个 (session, loop) 只留一行；旧 id 的正文没人再指向它。"""
    write_payload_sync(store, _record("s1", "old", 1, 0), None, 1, None)
    write_payload_sync(store, _record("s1", "new", 2, 0), None, 1, None)

    bodies = tmp_path / ".payloads" / "s1"
    assert not (bodies / "old.json").exists()
    assert (bodies / "new.json").is_file()


def test_purging_a_session_removes_its_body_directory(store, tmp_path):
    write_payload_sync(store, _record("s1", "p1", 1, 0), None, 1, None)
    write_payload_sync(store, _record("s2", "p2", 1, 0), None, 1, None)

    purge_payload_sync(store, "s1")

    assert not (tmp_path / ".payloads" / "s1").exists()
    assert (tmp_path / ".payloads" / "s2").is_dir()


def test_path_segments_that_could_escape_the_root_are_rejected(tmp_path):
    bodies = PayloadBodyStore(tmp_path / ".payloads")

    for bad in ("..", "a/b", "a\\b", "", ".hidden"):
        with pytest.raises(ValueError):
            bodies.path_for(bad, "p1")
        with pytest.raises(ValueError):
            bodies.path_for("s1", bad)


def test_writes_are_atomic_and_leave_no_temporary_files(store, tmp_path):
    for index in range(3):
        record = _record("s1", f"p{index}", 1, 0)
        write_payload_sync(store, replace(record, loop_name=f"loop-{index}"), None, 1, None)

    names = sorted(p.name for p in (tmp_path / ".payloads" / "s1").iterdir())

    assert names == ["p0.json", "p1.json", "p2.json"]
