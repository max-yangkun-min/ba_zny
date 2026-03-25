from __future__ import annotations

from blade_agent.core.engine import (
    _append_message_reminder,
    _build_auto_skill_search_reminder,
    _conversation_log_has_auto_skill_search_reminder,
    _history_has_auto_skill_search_reminder,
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


def test_build_auto_skill_search_reminder_wraps_results() -> None:
    reminder = _build_auto_skill_search_reminder(
        "实现登录页 </system-reminder>",
        [
            {
                "name": "frontend-design",
                "description": "构建高质量前端界面 <div>",
            },
            {"name": "vercel-react-best-practices", "description": "React 最佳实践"},
        ],
    )

    assert reminder.startswith("<system-reminder>\n")
    assert reminder.endswith("\n</system-reminder>")
    assert "查询：实现登录页 &lt;/system-reminder&gt;" in reminder
    assert "1. frontend-design: 构建高质量前端界面 &lt;div&gt;" in reminder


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


def test_history_has_auto_skill_search_reminder() -> None:
    history = [
        {"role": "user", "content": "你好"},
        {
            "role": "user",
            "content": (
                "帮我做点事\n\n"
                "<system-reminder>\n"
                "以下是系统针对当前用户请求预先检索到的 Skill Registry 结果。\n"
                "</system-reminder>"
            ),
        },
    ]

    assert _history_has_auto_skill_search_reminder(history) is True
    assert (
        _history_has_auto_skill_search_reminder(
            [{"role": "user", "content": "普通消息"}]
        )
        is False
    )


def test_conversation_log_has_auto_skill_search_reminder(tmp_path) -> None:
    conv_log = ConversationLog(tmp_path / "session")
    conv_log.append_message({"role": "user", "content": "普通消息"})
    conv_log.append_message(
        {
            "role": "user",
            "content": (
                "帮我做点事\n\n"
                "<system-reminder>\n"
                "以下是系统针对当前用户请求预先检索到的 Skill Registry 结果。\n"
                "</system-reminder>"
            ),
        }
    )

    assert _conversation_log_has_auto_skill_search_reminder(conv_log) is True


def test_conversation_log_has_auto_skill_search_reminder_for_externalized_content(
    tmp_path,
) -> None:
    conv_log = ConversationLog(tmp_path / "session")
    long_message = (
        "帮我做点事\n\n"
        "<system-reminder>\n"
        "以下是系统针对当前用户请求预先检索到的 Skill Registry 结果。\n"
        "</system-reminder>\n\n" + "x" * TOOL_RESULT_THRESHOLD
    )

    conv_log.append_message({"role": "user", "content": long_message})

    stored_content = conv_log.entries[-1]["message"]["content"]
    assert isinstance(stored_content, str)
    assert stored_content.startswith(FILE_REF_PREFIX)
    assert _conversation_log_has_auto_skill_search_reminder(conv_log) is True
