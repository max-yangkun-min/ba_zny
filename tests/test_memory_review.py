from __future__ import annotations

from datetime import datetime, timedelta, timezone


from blade_agent.host.memory import (
    is_low_value_session,
    should_start_memory_review,
)


def _pending(*, last_user_message_at: datetime, messages: list[dict]) -> dict:
    return {
        "last_user_message_at": last_user_message_at.isoformat(),
        "messages": messages,
    }


def test_low_value_session_filters_short_greeting() -> None:
    assert is_low_value_session([{"role": "user", "content": "你好"}])


def test_low_value_session_keeps_substantive_correction() -> None:
    messages = [
        {
            "role": "user",
            "content": "纠正一下，以后写 PRD 时请按背景、需求、验收标准、风险这个顺序。",
        },
        {"role": "assistant", "content": "已了解。"},
    ]
    assert not is_low_value_session(messages)


def test_review_waits_for_idle_window() -> None:
    now = datetime(2026, 5, 20, 12, 0, tzinfo=timezone.utc)
    pending = _pending(
        last_user_message_at=now - timedelta(minutes=9),
        messages=[
            {"role": "user", "content": "以后竞品分析先列结论，再列证据。"},
            {"role": "assistant", "content": "明白。"},
        ],
    )

    decision = should_start_memory_review(pending, now=now)

    assert not decision.should_review
    assert decision.reason == "idle_window_not_elapsed"


def test_explicit_memory_request_bypasses_idle_window() -> None:
    now = datetime(2026, 5, 20, 12, 0, tzinfo=timezone.utc)
    pending = _pending(
        last_user_message_at=now,
        messages=[
            {"role": "user", "content": "请记住：以后竞品分析先列结论，再列证据。"},
            {"role": "assistant", "content": "明白。"},
        ],
    )
    pending["force_review"] = True

    decision = should_start_memory_review(pending, now=now)

    assert decision.should_review
    assert decision.reason == "forced"


def test_review_starts_after_idle_window() -> None:
    now = datetime(2026, 5, 20, 12, 0, tzinfo=timezone.utc)
    pending = _pending(
        last_user_message_at=now - timedelta(minutes=11),
        messages=[
            {"role": "user", "content": "以后竞品分析先列结论，再列证据。"},
            {"role": "assistant", "content": "明白。"},
        ],
    )

    decision = should_start_memory_review(pending, now=now)

    assert decision.should_review
    assert decision.reason == "eligible"


def test_review_does_not_start_while_session_active() -> None:
    now = datetime(2026, 5, 20, 12, 0, tzinfo=timezone.utc)
    pending = _pending(
        last_user_message_at=now - timedelta(minutes=30),
        messages=[
            {"role": "user", "content": "以后竞品分析先列结论，再列证据。"},
            {"role": "assistant", "content": "明白。"},
        ],
    )

    decision = should_start_memory_review(pending, now=now, has_running_chat=True)

    assert not decision.should_review
    assert decision.reason == "session_active"
