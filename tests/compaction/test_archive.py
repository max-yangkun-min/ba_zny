from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest

from blade_agent.host.sessions.compaction.archive import Archiver
from blade_agent.host.sessions.compaction.compactor import _has_large_regular_tool_result

LARGE_RESULT = 12_000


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
        *_run_skill_pair("call-1", "x" * LARGE_RESULT, entry_id="tool-1"),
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
    messages = _run_skill_pair("call-1", "x" * LARGE_RESULT)
    txn = archiver.write(archiver.plan(messages, "cmp2"), messages, "cmp2")
    archiver.rollback(txn)
    assert not txn.temp_dir.exists()
    archiver.rollback(txn)
    assert not txn.temp_dir.exists()


def test_archive_transaction_rollback_after_commit_cleans_final_dir(monkeypatch, tmp_path: Path) -> None:
    monkeypatch.setattr("blade_agent.host.sessions.compaction.archive.secrets.token_hex", lambda _: "abc123")
    archiver = Archiver(tmp_path)
    messages = _run_skill_pair("call-1", "x" * LARGE_RESULT)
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
        # Read 返回超过归档阈值的内容——不归档（非 RunSkillTool）
        {
            "role": "assistant",
            "tool_calls": [
                {"id": "call-read", "type": "function", "function": {"name": "Read", "arguments": "{}"}}
            ],
        },
        {"role": "tool", "tool_call_id": "call-read", "content": "x" * LARGE_RESULT},
        # RunSkillTool 返回超过归档阈值的内容——归档
        *_run_skill_pair("call-skill", "y" * LARGE_RESULT),
        # RunSkillTool 小结果——不归档
        *_run_skill_pair("call-skill-small", "small"),
        # 非工具消息
        {"role": "assistant", "content": "not a tool"},
    ]
    plan = archiver.plan(messages, "cmp4")
    assert [item.filename for item in plan] == ["RunSkillTool-abc123.json"]


def test_archiver_inline_archives_large_read_results(monkeypatch, tmp_path: Path) -> None:
    monkeypatch.setattr("blade_agent.host.sessions.compaction.archive.secrets.token_hex", lambda _: "abc123")
    archiver = Archiver(tmp_path, artifacts_root=tmp_path / ".agent" / "artifacts")
    messages = [
        {
            "role": "assistant",
            "tool_calls": [
                {
                    "id": "read-1",
                    "type": "function",
                    "function": {
                        "name": "Read",
                        "arguments": '{"file_path":"/root/智能助手工作空间/session-1/paper-1.pdf"}',
                    },
                }
            ],
        },
        {"role": "tool", "tool_call_id": "read-1", "content": "正文" * 2000},
    ]

    result = archiver.inline_archive_messages(messages, "cmp-read")
    assert len(result.archived_files) == 1
    assert result.archived_files[0].filename == "read-1.json"
    assert result.archived_tool_calls[0].tool_call_id == "read-1"
    assert "[已归档工具结果]" in result.rewritten_messages[1]["content"]
    assert "原始文件: /root/智能助手工作空间/session-1/paper-1.pdf" in result.rewritten_messages[1]["content"]
    assert "不要读取归档路径" in result.rewritten_messages[1]["content"]
    archiver.commit(result.txn)
    assert (tmp_path / ".agent" / "artifacts" / "cmp-read" / "read-1.json").exists()


@pytest.mark.parametrize("agent_tool_name", ["Agent", "fork:Agent"])
def test_agent_tool_result_is_never_inline_archived(
    tmp_path: Path, agent_tool_name: str
) -> None:
    messages = [
        {
            "role": "assistant",
            "tool_calls": [
                {
                    "id": "agent-1",
                    "type": "function",
                    "function": {"name": agent_tool_name, "arguments": "{}"},
                }
            ],
        },
        {"role": "tool", "tool_call_id": "agent-1", "content": "x" * LARGE_RESULT},
    ]

    assert _has_large_regular_tool_result(messages) is False
    result = Archiver(tmp_path).inline_archive_messages(messages, "test-id")
    assert result.archived_files == []


def test_archiver_plan_avoids_filename_collisions_with_same_tool_name(
    monkeypatch, tmp_path: Path
) -> None:
    monkeypatch.setattr("blade_agent.host.sessions.compaction.archive.secrets.token_hex", lambda _: "abc123")
    archiver = Archiver(tmp_path)
    messages = [
        *_run_skill_pair("call-1", "x" * LARGE_RESULT),
        *_run_skill_pair("call-2", "y" * LARGE_RESULT),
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
        {"skill_id": "foo/bar", "tool_name": "add_scenario_unit", "result": "x" * LARGE_RESULT},
        ensure_ascii=False,
    )
    messages = _run_skill_pair("call-1", content)
    plan = archiver.plan(messages, "cmp-inner")
    assert [item.filename for item in plan] == ["add_scenario_unit-abc123.json"]


def test_archiver_plans_large_dynamic_skill_tool_results(
    monkeypatch, tmp_path: Path
) -> None:
    monkeypatch.setattr("blade_agent.host.sessions.compaction.archive.secrets.token_hex", lambda _: "abc123")
    archiver = Archiver(tmp_path)
    messages = [
        {
            "role": "assistant",
            "content": None,
            "tool_calls": [
                {
                    "id": "call-1",
                    "type": "function",
                    "function": {"name": "demo_tool", "arguments": "{}"},
                }
            ],
        },
        {
            "role": "tool",
            "tool_call_id": "call-1",
            "name": "skill_dynamic:demo:demo_tool",
            "_skill_origin": {
                "skill_id": "demo",
                "tool_name": "demo_tool",
                "invocation_mode": "dynamic_tool",
            },
            "content": "x" * LARGE_RESULT,
        },
    ]

    plan = archiver.plan(messages, "cmp-dynamic")

    assert [item.filename for item in plan] == ["demo_tool-abc123.json"]


def test_archiver_write_recreates_existing_temp_dir_and_commit_is_idempotent(
    monkeypatch, tmp_path: Path
) -> None:
    monkeypatch.setattr("blade_agent.host.sessions.compaction.archive.secrets.token_hex", lambda _: "abc123")
    archiver = Archiver(tmp_path)
    stale_dir = tmp_path / "archive" / ".tmp-cmp5"
    stale_dir.mkdir(parents=True, exist_ok=True)
    (stale_dir / "stale.txt").write_text("stale", encoding="utf-8")
    messages = _run_skill_pair("call-1", "x" * LARGE_RESULT)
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
    messages = _run_skill_pair("call-1", "x" * LARGE_RESULT)
    with pytest.raises(OSError):
        archiver.write(archiver.plan(messages, "cmp6"), messages, "cmp6")
    assert not (tmp_path / "archive" / ".tmp-cmp6").exists()


def test_archiver_build_archive_listing_handles_empty_and_non_empty(tmp_path: Path) -> None:
    archiver = Archiver(tmp_path)
    assert archiver.build_archive_listing([]) == ""
    messages = _run_skill_pair("call-1", "x" * LARGE_RESULT)
    plan = archiver.plan(messages, "cmp7")
    assert plan, "fixture should trigger archive"
    listing = archiver.build_archive_listing([plan[0]])
    assert "archive/cmp7/" in listing
