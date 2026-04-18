from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest

from blade_agent.host.sessions.compaction.archive import Archiver


def _run_skill_pair(
    call_id: str,
    content: str | dict[str, Any],
    *,
    entry_id: str | None = None,
) -> list[dict[str, Any]]:
    """构造一组 assistant(RunSkillTool tool_call) + tool 消息，模拟真实 RunSkillTool 调用。"""
    tool_msg: dict[str, Any] = {
        "role": "tool",
        "tool_call_id": call_id,
        "content": content,
    }
    if entry_id is not None:
        tool_msg["_entry_id"] = entry_id
    return [
        {
            "role": "assistant",
            "content": None,
            "tool_calls": [
                {
                    "id": call_id,
                    "type": "function",
                    "function": {"name": "RunSkillTool", "arguments": "{}"},
                }
            ],
        },
        tool_msg,
    ]


def test_archive_transaction_commit_makes_final_dir_visible(monkeypatch, tmp_path: Path) -> None:
    monkeypatch.setattr("blade_agent.host.sessions.compaction.archive.secrets.token_hex", lambda _: "abc123")
    archiver = Archiver(tmp_path)
    messages = [
        *_run_skill_pair("call-1", "x" * 3000, entry_id="tool-1"),
        *_run_skill_pair("call-2", "tiny"),
    ]
    plan = archiver.plan(messages, "cmp1")
    assert len(plan) == 1
    txn = archiver.write(plan, messages, "cmp1")
    assert not txn.final_dir.exists()
    archiver.commit(txn)
    assert txn.final_dir.exists()
    assert not txn.temp_dir.exists()
    assert (txn.final_dir / "RunSkillTool-abc123.json").exists()


def test_archive_transaction_rollback_cleans_temp_dir(monkeypatch, tmp_path: Path) -> None:
    monkeypatch.setattr("blade_agent.host.sessions.compaction.archive.secrets.token_hex", lambda _: "abc123")
    archiver = Archiver(tmp_path)
    messages = _run_skill_pair("call-1", "x" * 3000)
    txn = archiver.write(archiver.plan(messages, "cmp2"), messages, "cmp2")
    archiver.rollback(txn)
    assert not txn.temp_dir.exists()
    archiver.rollback(txn)
    assert not txn.temp_dir.exists()


def test_archive_transaction_rollback_after_commit_cleans_final_dir(monkeypatch, tmp_path: Path) -> None:
    monkeypatch.setattr("blade_agent.host.sessions.compaction.archive.secrets.token_hex", lambda _: "abc123")
    archiver = Archiver(tmp_path)
    messages = _run_skill_pair("call-1", "x" * 3000)
    txn = archiver.write(archiver.plan(messages, "cmp3"), messages, "cmp3")
    archiver.commit(txn)
    assert txn.final_dir.exists()
    archiver.rollback(txn)
    assert not txn.final_dir.exists()
    archiver.rollback(txn)
    assert not txn.final_dir.exists()


def test_archiver_only_plans_large_run_skill_tool_results(
    monkeypatch, tmp_path: Path
) -> None:
    """仅 RunSkillTool 的大结果被归档：非 RunSkillTool 的大结果（如 Read）跳过。"""
    monkeypatch.setattr("blade_agent.host.sessions.compaction.archive.secrets.token_hex", lambda _: "abc123")
    archiver = Archiver(tmp_path)
    messages = [
        # Read 返回 3000 字节——不归档（非 RunSkillTool）
        {
            "role": "assistant",
            "tool_calls": [
                {"id": "call-read", "type": "function", "function": {"name": "Read", "arguments": "{}"}}
            ],
        },
        {"role": "tool", "tool_call_id": "call-read", "content": "x" * 3000},
        # RunSkillTool 返回 3000 字节——归档
        *_run_skill_pair("call-skill", "y" * 3000),
        # RunSkillTool 小结果——不归档
        *_run_skill_pair("call-skill-small", "small"),
        # 非工具消息
        {"role": "assistant", "content": "not a tool"},
    ]
    plan = archiver.plan(messages, "cmp4")
    assert [item.filename for item in plan] == ["RunSkillTool-abc123.json"]


def test_archiver_plan_avoids_filename_collisions_with_same_tool_name(
    monkeypatch, tmp_path: Path
) -> None:
    monkeypatch.setattr("blade_agent.host.sessions.compaction.archive.secrets.token_hex", lambda _: "abc123")
    archiver = Archiver(tmp_path)
    messages = [
        *_run_skill_pair("call-1", "x" * 3000),
        *_run_skill_pair("call-2", "y" * 3000),
    ]

    plan = archiver.plan(messages, "cmp4b")

    assert [item.filename for item in plan] == ["RunSkillTool-abc123.json", "RunSkillTool-abc123-2.json"]


def test_archiver_uses_inner_tool_name_when_run_skill_tool_content_has_tool_name(
    monkeypatch, tmp_path: Path
) -> None:
    """RunSkillTool 的 content 含 tool_name 字段时，归档文件名用内部业务工具名。"""
    monkeypatch.setattr("blade_agent.host.sessions.compaction.archive.secrets.token_hex", lambda _: "abc123")
    archiver = Archiver(tmp_path)
    import json as _json

    content = _json.dumps(
        {"skill_id": "foo/bar", "tool_name": "add_scenario_unit", "result": "x" * 3000},
        ensure_ascii=False,
    )
    messages = _run_skill_pair("call-1", content)
    plan = archiver.plan(messages, "cmp-inner")
    assert [item.filename for item in plan] == ["add_scenario_unit-abc123.json"]


def test_archiver_write_recreates_existing_temp_dir_and_commit_is_idempotent(
    monkeypatch, tmp_path: Path
) -> None:
    monkeypatch.setattr("blade_agent.host.sessions.compaction.archive.secrets.token_hex", lambda _: "abc123")
    archiver = Archiver(tmp_path)
    stale_dir = tmp_path / "archive" / ".tmp-cmp5"
    stale_dir.mkdir(parents=True, exist_ok=True)
    (stale_dir / "stale.txt").write_text("stale", encoding="utf-8")
    messages = _run_skill_pair("call-1", "x" * 3000)
    txn = archiver.write(archiver.plan(messages, "cmp5"), messages, "cmp5")
    assert not (txn.temp_dir / "stale.txt").exists()
    archiver.commit(txn)
    archiver.commit(txn)
    assert txn.final_dir.exists()


def test_archiver_write_failure_rolls_back_temp_dir(monkeypatch, tmp_path: Path) -> None:
    monkeypatch.setattr("blade_agent.host.sessions.compaction.archive.secrets.token_hex", lambda _: "abc123")
    archiver = Archiver(tmp_path)
    original_write_text = Path.write_text

    def broken_write_text(self: Path, *args, **kwargs):
        if self.suffix == ".json":
            raise OSError("write failed")
        return original_write_text(self, *args, **kwargs)

    monkeypatch.setattr(Path, "write_text", broken_write_text)
    messages = _run_skill_pair("call-1", "x" * 3000)
    with pytest.raises(OSError):
        archiver.write(archiver.plan(messages, "cmp6"), messages, "cmp6")
    assert not (tmp_path / "archive" / ".tmp-cmp6").exists()


def test_archiver_build_archive_listing_handles_empty_and_non_empty(tmp_path: Path) -> None:
    archiver = Archiver(tmp_path)
    assert archiver.build_archive_listing([]) == ""
    messages = _run_skill_pair("call-1", "x" * 3000)
    plan = archiver.plan(messages, "cmp7")
    assert plan, "fixture should trigger archive"
    listing = archiver.build_archive_listing([plan[0]])
    assert "archive/cmp7/" in listing
