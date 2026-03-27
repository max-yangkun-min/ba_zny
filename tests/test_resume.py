"""Tests for conversation rewind functionality."""

import json

from blade_agent.core.session import ConversationLog


def _make_log(tmp_path):
    """Create a ConversationLog with a few user/assistant exchanges."""
    session_dir = tmp_path / "test-session"
    log = ConversationLog(session_dir)
    log.create("test-session", "test-model", "test intent")

    # Simulate: user1 -> asst1 -> user2 -> asst2 -> user3 -> asst3
    log.append_message({"role": "user", "content": "first question"})
    log.append_message({"role": "assistant", "content": "first answer"})
    log.append_message({"role": "user", "content": "second question"})
    log.append_message({"role": "assistant", "content": "second answer"})
    log.append_message({"role": "user", "content": "third question"})
    log.append_message({"role": "assistant", "content": "third answer"})
    return log


def test_list_user_checkpoints(tmp_path):
    """list_user_checkpoints returns only user messages."""
    log = _make_log(tmp_path)
    checkpoints = log.list_user_checkpoints()
    nodes = checkpoints["nodes"]

    assert len(nodes) == 3
    assert checkpoints["leaf_id"] == nodes[2]["id"]
    assert nodes[0]["content"] == "first question"
    assert nodes[1]["content"] == "second question"
    assert nodes[2]["content"] == "third question"
    assert nodes[0]["parent_id"] is None
    assert nodes[1]["parent_id"] == nodes[0]["id"]
    assert nodes[2]["parent_id"] == nodes[1]["id"]
    # All have id and timestamp
    for cp in nodes:
        assert "id" in cp
        assert "parent_id" in cp
        assert "timestamp" in cp
        assert "content_preview" in cp


def test_list_user_checkpoints_excludes_compaction(tmp_path):
    """Compaction summary (synthetic user message) is excluded."""
    from blade_agent.core.executor.compaction import COMPACTION_SUMMARY_PREFIX

    session_dir = tmp_path / "test-session"
    log = ConversationLog(session_dir)
    log.create("test-session", "test-model", "intent")
    log.append_message({"role": "user", "content": "real question"})
    log.append_message(
        {
            "role": "user",
            "content": f"{COMPACTION_SUMMARY_PREFIX}summary here</summary>",
        }
    )
    log.append_message({"role": "user", "content": "another real question"})

    checkpoints = log.list_user_checkpoints()
    nodes = checkpoints["nodes"]
    assert len(nodes) == 2
    assert nodes[0]["content"] == "real question"
    assert nodes[1]["content"] == "another real question"


def test_list_user_checkpoints_excludes_system_reminder_and_extracts_text(tmp_path):
    session_dir = tmp_path / "test-session"
    log = ConversationLog(session_dir)
    log.create("test-session", "test-model", "intent")
    log.append_message({"role": "user", "content": "real question"})
    log.append_message(
        {
            "role": "user",
            "content": "<system-reminder>\ninternal\n</system-reminder>",
        }
    )
    log.append_message(
        {
            "role": "user",
            "content": [
                {"type": "image_url", "image_url": {"url": "https://example.com/a.png"}},
                {"type": "text", "text": "question with image"},
            ],
        }
    )

    checkpoints = log.list_user_checkpoints()
    nodes = checkpoints["nodes"]

    assert [node["content"] for node in nodes] == ["real question", "question with image"]
    assert nodes[1]["content_preview"] == "question with image"
    assert checkpoints["leaf_id"] == nodes[1]["id"]


def test_list_user_checkpoints_returns_parent_ids_and_leaf_for_branch(tmp_path):
    log = _make_log(tmp_path)
    original = log.list_user_checkpoints()["nodes"]

    log.rewind_to(original[1]["id"])
    log.append_message({"role": "user", "content": "branch question"})
    log.append_message({"role": "assistant", "content": "branch answer"})

    checkpoints = log.list_user_checkpoints()
    nodes = checkpoints["nodes"]
    by_content = {node["content"]: node for node in nodes}

    assert by_content["first question"]["parent_id"] is None
    assert by_content["second question"]["parent_id"] == by_content["first question"]["id"]
    assert by_content["third question"]["parent_id"] == by_content["second question"]["id"]
    assert by_content["branch question"]["parent_id"] == by_content["first question"]["id"]
    assert checkpoints["leaf_id"] == by_content["branch question"]["id"]


def test_rewind_to_rewinds_leaf(tmp_path):
    """rewind_to sets leaf_id to the parent of the target entry."""
    log = _make_log(tmp_path)
    checkpoints = log.list_user_checkpoints()["nodes"]

    # Resume to "second question" -> leaf should be before it (i.e., asst1)
    target_id = checkpoints[1]["id"]
    target_entry = log.by_id[target_id]
    expected_parent = target_entry["parent_id"]

    result = log.rewind_to(target_id)

    assert log.leaf_id == expected_parent
    assert result["id"] == target_id
    assert result["content"] == "second question"


def test_checkout_before(tmp_path):
    """checkout(before) rewinds to the parent of the target entry."""
    log = _make_log(tmp_path)
    checkpoints = log.list_user_checkpoints()["nodes"]

    target_id = checkpoints[1]["id"]
    target_entry = log.by_id[target_id]
    expected_parent = target_entry["parent_id"]

    result = log.checkout(target_id, "before")

    assert log.leaf_id == expected_parent
    assert result == {
        "id": target_id,
        "content": "second question",
        "position": "before",
    }


def test_rewind_to_returns_text_only_for_multimodal_message(tmp_path):
    session_dir = tmp_path / "test-session"
    log = ConversationLog(session_dir)
    log.create("test-session", "test-model", "intent")

    entry_id = log.append_message(
        {
            "role": "user",
            "content": [
                {"type": "image_url", "image_url": {"url": "https://example.com/a.png"}},
                {"type": "text", "text": "question with image"},
            ],
        }
    )

    result = log.rewind_to(entry_id)

    assert result["content"] == "question with image"


def test_rewind_to_build_context(tmp_path):
    """After rewind, build_context returns history up to (not including) target."""
    log = _make_log(tmp_path)
    checkpoints = log.list_user_checkpoints()["nodes"]

    # Resume to "second question" -> context should have: user1, asst1
    log.rewind_to(checkpoints[1]["id"])
    context = log.build_context()

    assert len(context) == 2
    assert context[0]["content"] == "first question"
    assert context[1]["content"] == "first answer"


def test_switch_to_branch(tmp_path):
    log = _make_log(tmp_path)
    checkpoints = log.list_user_checkpoints()["nodes"]
    second_question = checkpoints[1]
    expected_leaf = next(
        entry["id"]
        for entry in log.entries
        if entry.get("kind") == "message"
        and entry.get("message", {}).get("content") == "third answer"
    )

    log.rewind_to(second_question["id"])
    log.append_message({"role": "user", "content": "branch question"})
    log.append_message({"role": "assistant", "content": "branch answer"})

    result = log.switch_to_branch(second_question["id"])

    assert result["id"] == second_question["id"]
    assert result["leaf_id"] == expected_leaf
    assert log.leaf_id == expected_leaf

    context = log.build_context()
    assert [message["content"] for message in context] == [
        "first question",
        "first answer",
        "second question",
        "second answer",
        "third question",
        "third answer",
    ]


def test_checkout_turn_end(tmp_path):
    log = _make_log(tmp_path)
    checkpoints = log.list_user_checkpoints()["nodes"]
    second_question = checkpoints[1]
    expected_leaf = next(
        entry["id"]
        for entry in log.entries
        if entry.get("kind") == "message"
        and entry.get("message", {}).get("content") == "third answer"
    )

    log.rewind_to(second_question["id"])
    log.append_message({"role": "user", "content": "branch question"})
    log.append_message({"role": "assistant", "content": "branch answer"})

    result = log.checkout(second_question["id"], "turn_end")

    assert result == {
        "id": second_question["id"],
        "content": "",
        "position": "turn_end",
    }
    assert log.leaf_id == expected_leaf

    context = log.build_context()
    assert [message["content"] for message in context] == [
        "first question",
        "first answer",
        "second question",
        "second answer",
        "third question",
        "third answer",
    ]


def test_rewind_then_new_message(tmp_path):
    """After rewind, appending a new message creates a branch."""
    log = _make_log(tmp_path)
    checkpoints = log.list_user_checkpoints()["nodes"]

    log.rewind_to(checkpoints[1]["id"])
    log.append_message({"role": "user", "content": "different question"})

    context = log.build_context()
    assert len(context) == 3
    assert context[0]["content"] == "first question"
    assert context[1]["content"] == "first answer"
    assert context[2]["content"] == "different question"


def test_rewind_persists_across_load(tmp_path):
    """Resume marker survives load() when no new messages are appended."""
    log = _make_log(tmp_path)
    checkpoints = log.list_user_checkpoints()["nodes"]
    target_id = checkpoints[1]["id"]

    log.rewind_to(target_id)
    expected_leaf = log.leaf_id

    # Simulate process restart: create new log and load from disk
    log2 = ConversationLog(log.session_dir)
    log2.load()

    assert log2.leaf_id == expected_leaf
    context = log2.build_context()
    assert len(context) == 2
    assert context[-1]["content"] == "first answer"


def test_rewind_consumed_after_new_message(tmp_path):
    """After rewind + new message, load() follows the new branch."""
    log = _make_log(tmp_path)
    checkpoints = log.list_user_checkpoints()["nodes"]

    log.rewind_to(checkpoints[1]["id"])
    log.append_message({"role": "user", "content": "new branch msg"})
    log.append_message({"role": "assistant", "content": "new branch reply"})

    # Reload from disk
    log2 = ConversationLog(log.session_dir)
    log2.load()

    context = log2.build_context()
    assert len(context) == 4
    assert context[2]["content"] == "new branch msg"
    assert context[3]["content"] == "new branch reply"


def test_rewind_to_first_message(tmp_path):
    """Resuming to the first user message gives empty context (before any user msg)."""
    log = _make_log(tmp_path)
    checkpoints = log.list_user_checkpoints()["nodes"]

    log.rewind_to(checkpoints[0]["id"])
    context = log.build_context()
    assert len(context) == 0


def test_rewind_to_first_message_persists(tmp_path):
    """Rewinding to first message survives load() even when parentId is None."""
    log = _make_log(tmp_path)
    checkpoints = log.list_user_checkpoints()["nodes"]

    log.rewind_to(checkpoints[0]["id"])
    assert log.leaf_id is None

    # Reload from disk -- this is the key: target_id=None must not be confused
    # with "no rewind happened"
    log2 = ConversationLog(log.session_dir)
    log2.load()
    assert log2.leaf_id is None
    context = log2.build_context()
    assert len(context) == 0


def test_rewind_to_first_message_then_new_chat(tmp_path):
    """After rewinding to first message, a new message starts a fresh branch."""
    log = _make_log(tmp_path)
    checkpoints = log.list_user_checkpoints()["nodes"]

    log.rewind_to(checkpoints[0]["id"])

    # Simulate engine.chat(): reload, build_context, append new message
    log2 = ConversationLog(log.session_dir)
    log2.load()
    log2.append_message({"role": "user", "content": "fresh start"})

    context = log2.build_context()
    assert len(context) == 1
    assert context[0]["content"] == "fresh start"


def test_rewind_to_invalid_entry(tmp_path):
    """rewind_to raises ValueError for non-existent entry."""
    log = _make_log(tmp_path)
    try:
        log.rewind_to("nonexistent")
        assert False, "Should have raised ValueError"
    except ValueError as e:
        assert "not found" in str(e)


def test_rewind_to_non_user_entry(tmp_path):
    """rewind_to raises ValueError for assistant message entry."""
    log = _make_log(tmp_path)
    # Find an assistant entry
    for entry in log.entries:
        if entry.get("kind") == "message" and entry["message"]["role"] == "assistant":
            try:
                log.rewind_to(entry["id"])
                assert False, "Should have raised ValueError"
            except ValueError as e:
                assert "not a user message" in str(e)
            break


def test_rewind_jsonl_append_only(tmp_path):
    """Resume does not modify existing JSONL lines, only appends."""
    log = _make_log(tmp_path)
    session_file = log._agent_dir / "session.jsonl"
    lines_before = len(session_file.read_text().splitlines())

    checkpoints = log.list_user_checkpoints()["nodes"]
    log.rewind_to(checkpoints[1]["id"])

    lines_after = len(session_file.read_text().splitlines())
    # Only one new line (the rewind marker)
    assert lines_after == lines_before + 1

    # Last line is the rewind entry
    last_line = session_file.read_text().splitlines()[-1]
    entry = json.loads(last_line)
    assert entry["kind"] == "rewind_marker"


def test_rewind_engine_flow_separate_instances(tmp_path):
    """Simulate the real engine flow: separate ConversationLog instances for
    create_session, chat, rewind, chat -- verifying no old messages leak."""
    session_dir = tmp_path / "test-session"

    # 1. create_session: creates header
    log1 = ConversationLog(session_dir)
    log1.create("test-session", "test-model", "intent")

    # 2. First chat(): new instance, load, append user+assistant
    log2 = ConversationLog(session_dir)
    log2.load()
    history2 = log2.build_context()
    assert history2 == []
    log2.append_message({"role": "user", "content": "old question"})
    log2.append_message({"role": "assistant", "content": "old answer"})

    # 3. rewind(): new instance, load, rewind to the user message
    log3 = ConversationLog(session_dir)
    log3.load()
    checkpoints = log3.list_user_checkpoints()["nodes"]
    assert len(checkpoints) == 1
    assert checkpoints[0]["content"] == "old question"
    log3.rewind_to(checkpoints[0]["id"])

    # 4. Second chat(): new instance, load, build_context, append new user msg
    log4 = ConversationLog(session_dir)
    log4.load()
    history4 = log4.build_context()
    # KEY ASSERTION: context must be empty (no old messages)
    assert history4 == [], (
        f"Expected empty context after rewind, got {len(history4)} messages"
    )

    log4.append_message({"role": "user", "content": "new question"})
    history4.append({"role": "user", "content": "new question"})

    # Only the new message should be in context
    assert len(history4) == 1
    assert history4[0]["content"] == "new question"

    # Verify build_context from disk also correct
    log5 = ConversationLog(session_dir)
    log5.load()
    history5 = log5.build_context()
    assert len(history5) == 1
    assert history5[0]["content"] == "new question"


def test_background_manager_reset_tracking():
    """reset_tracking clears queue and read markers without touching tasks."""
    from blade_agent.core.executor.background import (
        BackgroundManager,
        BgTask,
        BgTaskStatus,
    )

    mgr = BackgroundManager()
    # Manually add a fake task
    task = BgTask(id="bg-1", command="echo hi", status=BgTaskStatus.DONE)
    mgr._tasks["bg-1"] = task
    mgr._completed_queue.append("bg-1")
    mgr._output_read.add("bg-1")

    mgr.reset_tracking()

    assert mgr._completed_queue == []
    assert mgr._output_read == set()
    # Task itself still exists
    assert "bg-1" in mgr._tasks
