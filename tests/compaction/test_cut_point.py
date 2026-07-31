from __future__ import annotations

import pytest

from blade_agent.host.sessions.compaction.cut_point import find_cut_point
from blade_agent.host.sessions.compaction.types import CompactionConfig, CompactionSkipped


def test_find_cut_point_aligns_to_user_message() -> None:
    messages = [
        {"role": "user", "content": "A" * 18_000},
        {"role": "assistant", "content": "B" * 18_000},
        {"role": "user", "content": "C" * 18_000},
        {"role": "assistant", "content": "D" * 18_000},
    ]
    cut = find_cut_point(messages, CompactionConfig(ratio=0.75, context_window=80_000))
    assert cut.keep_from_index == 2


def test_find_cut_point_keeps_whole_last_turn_when_single_turn_exceeds_budget() -> None:
    messages = [
        {"role": "user", "content": "A" * 12_000},
        {"role": "assistant", "content": "B" * 12_000},
        {"role": "user", "content": "C" * 35_000},
        {"role": "assistant", "content": "D" * 35_000},
    ]
    config = CompactionConfig(ratio=0.75, context_window=80_000)
    cut = find_cut_point(messages, config)
    assert cut.keep_from_index == 2
    assert cut.tokens_kept > config.target_kept_budget


def test_find_cut_point_raises_when_history_too_short() -> None:
    messages = [
        {"role": "user", "content": "只有一轮"},
        {"role": "assistant", "content": "还不该压缩"},
    ]
    with pytest.raises(CompactionSkipped):
        find_cut_point(messages, CompactionConfig())


def test_cut_point_never_orphans_a_tool_call() -> None:
    """截断是孤儿 tool_call 的常见来源；切点必须落在完整轮次边界上。"""
    from blade_agent.host.llm.repair import validate_invariants

    messages = [
        {"role": "user", "content": "A" * 18_000},
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {"id": "c1", "type": "function", "function": {"name": "Bash", "arguments": "{}"}}
            ],
        },
        {"role": "tool", "tool_call_id": "c1", "content": "B" * 18_000},
        {"role": "user", "content": "C" * 18_000},
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {"id": "c2", "type": "function", "function": {"name": "Bash", "arguments": "{}"}}
            ],
        },
        {"role": "tool", "tool_call_id": "c2", "content": "D" * 18_000},
    ]

    cut = find_cut_point(messages, CompactionConfig(ratio=0.75, context_window=80_000))

    assert validate_invariants(messages[cut.keep_from_index :]) == []
