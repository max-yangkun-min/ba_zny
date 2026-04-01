from __future__ import annotations

from blade_agent.core.engine import (
    _append_message_reminder,
    _build_skills_reminder,
    _get_session_local_skills,
    _has_marker_in_log,
    _LOCAL_SKILLS_INJECTED_MARKER,
    _REMOTE_SKILLS_SEARCHED_MARKER,
    _should_auto_search_skills,
)
from blade_agent.core.session import (
    ConversationLog,
    FILE_REF_PREFIX,
    TOOL_RESULT_THRESHOLD,
)


def test_should_skip_simple_greeting() -> None:
    assert _should_auto_search_skills("你好") is False
    assert _should_auto_search_skills("thanks!") is False
    assert _should_auto_search_skills("继续") is False
    assert _should_auto_search_skills("修复报错") is False


def test_should_trigger_for_task_keywords() -> None:
    assert _should_auto_search_skills("帮我实现一个 React 登录页") is True
    assert _should_auto_search_skills("这个 Python 报错怎么修复？") is True


def test_should_trigger_for_long_problem_statement() -> None:
    assert (
        _should_auto_search_skills("我想把当前规划模式的交互重新整理一下并减少模型反问")
        is True
    )


def test_append_message_reminder_for_string_and_parts() -> None:
    reminder = "<system-reminder>hint</system-reminder>"
    assert (
        _append_message_reminder("原始消息", reminder)
        == "原始消息\n\n<system-reminder>hint</system-reminder>"
    )

    parts = [{"type": "text", "text": "原始消息"}]
    appended = _append_message_reminder(parts, reminder)
    assert isinstance(appended, list)
    assert appended[-1] == {
        "type": "text",
        "text": "\n\n<system-reminder>hint</system-reminder>",
    }


def test_build_skills_reminder_with_only_local() -> None:
    reminder = _build_skills_reminder(
        [{"name": "frontend-design", "description": "构建高质量前端界面"}],
        [],
    )

    assert (
        reminder
        == "<system-reminder>\n"
        "<skills>\n"
        f"{_LOCAL_SKILLS_INJECTED_MARKER}\n"
        '  <skill name="frontend-design" source="local">构建高质量前端界面</skill>\n'
        "</skills>\n"
        "</system-reminder>"
    )
    assert "<instructions>" not in reminder


def test_build_skills_reminder_with_only_remote() -> None:
    reminder = _build_skills_reminder([], [{"name": "remote-helper", "description": "远端能力"}])

    assert (
        reminder
        == "<system-reminder>\n"
        "<skills>\n"
        f"{_REMOTE_SKILLS_SEARCHED_MARKER}\n"
        '  <skill name="remote-helper" source="remote">远端能力</skill>\n'
        "</skills>\n"
        "<instructions>\n"
        "- remote 技能需要先调用 GetSkillContent 下载到本地后再使用\n"
        "- 如果这些结果相关，请优先继续探索 skill registry，而不是立刻反问用户\n"
        "- 如果结果不相关，可忽略此提醒\n"
        "</instructions>\n"
        "</system-reminder>"
    )


def test_build_skills_reminder_with_both_local_and_remote() -> None:
    reminder = _build_skills_reminder(
        [{"name": "frontend-design", "description": "构建高质量前端界面"}],
        [{"name": "remote-helper", "description": "远端能力"}],
    )

    assert (
        reminder
        == "<system-reminder>\n"
        "<skills>\n"
        f"{_LOCAL_SKILLS_INJECTED_MARKER}\n"
        '  <skill name="frontend-design" source="local">构建高质量前端界面</skill>\n'
        f"{_REMOTE_SKILLS_SEARCHED_MARKER}\n"
        '  <skill name="remote-helper" source="remote">远端能力</skill>\n'
        "</skills>\n"
        "<instructions>\n"
        "- local 技能已在本地，可直接使用\n"
        "- remote 技能需要先调用 GetSkillContent 下载到本地后再使用\n"
        "- 如果这些结果相关，请优先继续探索 skill registry，而不是立刻反问用户\n"
        "- 如果结果不相关，可忽略此提醒\n"
        "</instructions>\n"
        "</system-reminder>"
    )
    assert _LOCAL_SKILLS_INJECTED_MARKER in reminder
    assert _REMOTE_SKILLS_SEARCHED_MARKER in reminder


def test_build_skills_reminder_with_empty_lists() -> None:
    assert _build_skills_reminder([], []) is None


def test_build_skills_reminder_xml_escapes_special_chars() -> None:
    reminder = _build_skills_reminder(
        [{"name": 'name "quoted"', "description": "本地 <标签>"}],
        [{"name": "remote", "description": "remote <meta>"}],
    )

    assert 'name="name &quot;quoted&quot;" source="local">本地 &lt;标签&gt;</skill>' in reminder
    assert 'name="remote" source="remote">remote &lt;meta&gt;</skill>' in reminder


def test_has_marker_in_log_detects_presence_and_absence(tmp_path) -> None:
    conv_log = ConversationLog(tmp_path / "session")
    conv_log.append_message(
        {"role": "user", "content": f"prefix {_LOCAL_SKILLS_INJECTED_MARKER} suffix"}
    )
    conv_log.append_message({"role": "assistant", "content": "normal message"})

    assert _has_marker_in_log(conv_log, _LOCAL_SKILLS_INJECTED_MARKER) is True
    assert _has_marker_in_log(conv_log, _REMOTE_SKILLS_SEARCHED_MARKER) is False


def test_has_marker_in_log_detects_marker_in_externalized_content(tmp_path) -> None:
    conv_log = ConversationLog(tmp_path / "session")
    long_message = (
        f"prefix {_REMOTE_SKILLS_SEARCHED_MARKER} " + "x" * TOOL_RESULT_THRESHOLD
    )
    conv_log.append_message({"role": "user", "content": long_message})

    stored_content = conv_log.entries[-1]["message"]["content"]
    assert isinstance(stored_content, str)
    assert stored_content.startswith(FILE_REF_PREFIX)
    assert _has_marker_in_log(conv_log, _REMOTE_SKILLS_SEARCHED_MARKER) is True


def test_get_session_local_skills_with_normal_directory(tmp_path) -> None:
    session_dir = tmp_path / "session"
    skills_dir = session_dir / ".agent" / "skills"
    skills_dir.mkdir(parents=True)

    skill_a = skills_dir / "a"
    skill_a.mkdir()
    (skill_a / "SKILL.md").write_text(
        "---\nname: 技能A\ndescription: 描述A\n---\n",
        encoding="utf-8",
    )

    skill_b = skills_dir / "b"
    skill_b.mkdir()
    (skill_b / "COMMAND.md").write_text(
        "---\nname: 技能B\ndescription: 描述B\n---\n",
        encoding="utf-8",
    )

    assert _get_session_local_skills(session_dir) == [
        {"name": "技能A", "description": "描述A"},
        {"name": "技能B", "description": "描述B"},
    ]


def test_get_session_local_skills_with_empty_directory(tmp_path) -> None:
    session_dir = tmp_path / "session"
    (session_dir / ".agent" / "skills").mkdir(parents=True)
    assert _get_session_local_skills(session_dir) == []


def test_get_session_local_skills_skip_without_skill_documents(tmp_path) -> None:
    session_dir = tmp_path / "session"
    skills_dir = session_dir / ".agent" / "skills"
    skills_dir.mkdir(parents=True)

    skip_dir = skills_dir / "skip"
    skip_dir.mkdir()
    (skip_dir / "README.md").write_text("# skip", encoding="utf-8")

    valid_dir = skills_dir / "valid"
    valid_dir.mkdir()
    (valid_dir / "SKILL.md").write_text(
        "---\nname: valid\ndescription: ok\n---\n",
        encoding="utf-8",
    )

    assert _get_session_local_skills(session_dir) == [
        {"name": "valid", "description": "ok"}
    ]


def test_get_session_local_skills_deduplicate_by_name(tmp_path) -> None:
    session_dir = tmp_path / "session"
    skills_dir = session_dir / ".agent" / "skills"
    skills_dir.mkdir(parents=True)

    first = skills_dir / "first"
    first.mkdir()
    (first / "SKILL.md").write_text(
        "---\nname: duplicate\ndescription: first\n---\n",
        encoding="utf-8",
    )

    second = skills_dir / "second"
    second.mkdir()
    (second / "SKILL.md").write_text(
        "---\nname: duplicate\ndescription: second\n---\n",
        encoding="utf-8",
    )

    assert _get_session_local_skills(session_dir) == [
        {"name": "duplicate", "description": "first"}
    ]


def test_get_session_local_skills_with_non_text_metadata(tmp_path) -> None:
    session_dir = tmp_path / "session"
    skills_dir = session_dir / ".agent" / "skills"
    skills_dir.mkdir(parents=True)

    invalid = skills_dir / "numeric"
    invalid.mkdir()
    (invalid / "SKILL.md").write_text(
        "---\nname: 123\ndescription: 456\n---\n",
        encoding="utf-8",
    )

    assert _get_session_local_skills(session_dir) == [{"name": "123", "description": "456"}]


def test_get_session_local_skills_with_invalid_encoding_is_robust(tmp_path) -> None:
    session_dir = tmp_path / "session"
    skills_dir = session_dir / ".agent" / "skills"
    skills_dir.mkdir(parents=True)

    invalid = skills_dir / "broken"
    invalid.mkdir()
    (invalid / "SKILL.md").write_bytes(b"\xff\xfe\x00\x00")

    assert _get_session_local_skills(session_dir) == [
        {"name": "broken", "description": ""}
    ]
