"""The hard invariant: whatever broke last turn, the next request must be sendable."""

from __future__ import annotations

import json
import random
from typing import Any

import pytest

from blade_agent.host.llm.compat import DIALECTS, OpenAICompat
from blade_agent.host.llm.repair import (
    SYNTHETIC_TOOL_RESULT,
    repair_messages,
    validate_invariants,
)


def _assistant(*call_ids: str, content: Any = "") -> dict[str, Any]:
    return {
        "role": "assistant",
        "content": content,
        "tool_calls": [
            {
                "id": call_id,
                "type": "function",
                "function": {"name": "Bash", "arguments": "{}"},
            }
            for call_id in call_ids
        ],
    }


def _tool(call_id: str, content: str = "ok") -> dict[str, Any]:
    return {"role": "tool", "tool_call_id": call_id, "content": content}


def test_healthy_history_is_left_alone() -> None:
    messages = [
        {"role": "user", "content": "看一下目录"},
        _assistant("c1"),
        _tool("c1"),
        {"role": "assistant", "content": "好了"},
    ]

    repaired, repairs = repair_messages(messages)

    assert repaired == messages
    assert repairs == []


def test_interrupted_tool_call_gets_a_synthetic_result() -> None:
    # 智能体被中断、审批被拒、进程崩溃都会留下没有结果的 tool_call。
    messages = [{"role": "user", "content": "跑一下"}, _assistant("c1")]

    repaired, repairs = repair_messages(messages)

    assert [item["role"] for item in repaired] == ["user", "assistant", "tool"]
    assert repaired[-1]["content"] == SYNTHETIC_TOOL_RESULT
    assert repaired[-1]["tool_call_id"] == "c1"
    assert [item.kind for item in repairs] == ["synthetic_tool_result"]
    assert validate_invariants(repaired) == []


def test_partially_answered_parallel_calls_are_completed_in_order() -> None:
    messages = [{"role": "user", "content": "并行跑"}, _assistant("c1", "c2"), _tool("c2")]

    repaired, _ = repair_messages(messages)

    assert [item.get("tool_call_id") for item in repaired[2:]] == ["c1", "c2"]
    assert repaired[2]["content"] == SYNTHETIC_TOOL_RESULT
    assert repaired[3]["content"] == "ok"


def test_orphan_tool_result_is_dropped() -> None:
    # 无法凭空造出发起调用的 assistant，只能丢弃。
    messages = [{"role": "user", "content": "继续"}, _tool("ghost")]

    repaired, repairs = repair_messages(messages)

    assert [item["role"] for item in repaired] == ["user"]
    assert [item.kind for item in repairs] == ["orphan_tool_result_dropped"]


def test_consecutive_user_messages_are_merged() -> None:
    messages = [
        {"role": "user", "content": "第一句"},
        {"role": "user", "content": "第二句"},
    ]

    repaired, repairs = repair_messages(messages)

    assert len(repaired) == 1
    assert repaired[0]["content"] == "第一句\n\n第二句"
    assert [item.kind for item in repairs] == ["user_messages_merged"]


def test_null_content_becomes_empty_string() -> None:
    messages = [{"role": "user", "content": None}]

    repaired, repairs = repair_messages(messages)

    assert repaired[0]["content"] == ""
    assert [item.kind for item in repairs] == ["null_content_filled"]


def test_truncated_tool_arguments_are_repaired_and_preserved() -> None:
    raw = '{"command":"pwd",'
    messages = [
        {"role": "user", "content": "跑"},
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {"id": "c1", "type": "function", "function": {"name": "Bash", "arguments": raw}}
            ],
        },
        _tool("c1"),
    ]

    repaired, repairs = repair_messages(messages)

    arguments = json.loads(repaired[1]["tool_calls"][0]["function"]["arguments"])
    assert arguments["original_malformed_arguments"] == raw
    assert "tool_arguments_repaired" in {item.kind for item in repairs}


def test_missing_tool_call_id_is_generated_and_result_still_pairs() -> None:
    messages = [
        {"role": "user", "content": "跑"},
        {"role": "assistant", "content": "", "tool_calls": [{"function": {"name": "Bash"}}]},
    ]

    repaired, _ = repair_messages(messages)

    generated = repaired[1]["tool_calls"][0]["id"]
    assert generated
    assert repaired[2]["tool_call_id"] == generated
    assert validate_invariants(repaired) == []


def test_duplicate_tool_call_ids_are_made_unique() -> None:
    messages = [{"role": "user", "content": "跑"}, _assistant("c1", "c1")]

    repaired, repairs = repair_messages(messages)

    ids = [call["id"] for call in repaired[1]["tool_calls"]]
    assert len(set(ids)) == 2
    assert "tool_call_id_deduped" in {item.kind for item in repairs}


def test_long_tool_call_ids_are_rewritten_on_both_sides() -> None:
    compat = OpenAICompat(tool_call_id_max_length=8)
    messages = [{"role": "user", "content": "跑"}, _assistant("c" * 40), _tool("c" * 40)]

    repaired, _ = repair_messages(messages, compat)

    call_id = repaired[1]["tool_calls"][0]["id"]
    assert len(call_id) == 8
    assert repaired[2]["tool_call_id"] == call_id
    assert validate_invariants(repaired, compat) == []


def test_assistant_content_null_with_tool_calls_becomes_empty_string() -> None:
    messages = [{"role": "user", "content": "跑"}, _assistant("c1", content=None), _tool("c1")]

    repaired, _ = repair_messages(messages)

    assert repaired[1]["content"] == ""


def test_empty_history_still_produces_a_sendable_request() -> None:
    repaired, repairs = repair_messages([])

    assert repaired
    assert repaired[-1]["role"] == "user"
    assert [item.kind for item in repairs] == ["last_resort"]


def test_invalid_entries_are_dropped() -> None:
    messages = [
        {"role": "user", "content": "跑"},
        "not a message",
        {"role": "wizard", "content": "?"},
    ]

    repaired, repairs = repair_messages(messages)  # type: ignore[arg-type]

    assert [item["role"] for item in repaired] == ["user"]
    assert {item.kind for item in repairs} == {"drop_invalid_message"}


# --- fuzzing -------------------------------------------------------------
# 残缺历史的组合太多，写不完手写用例；随机生成再断言不变量恒成立。

_ROLES = ("user", "assistant", "tool", "system", "wizard")


def _random_message(rng: random.Random, index: int) -> Any:
    role = rng.choice(_ROLES)
    if role == "assistant" and rng.random() < 0.6:
        count = rng.randint(1, 3)
        calls = []
        for order in range(count):
            call_id = rng.choice(["", f"c{index}_{order}", "dup", "x" * 60])
            arguments = rng.choice(["{}", '{"a":1', "", {"a": 1}, None])
            calls.append(
                {"id": call_id, "type": "function", "function": {"name": "T", "arguments": arguments}}
            )
        return {"role": "assistant", "content": rng.choice(["", None, "文本"]), "tool_calls": calls}
    if role == "tool":
        return {
            "role": "tool",
            "tool_call_id": rng.choice(["", "dup", f"c{index}_0", "ghost"]),
            "content": rng.choice(["ok", None]),
        }
    if role == "wizard":
        return rng.choice([{"role": "wizard", "content": "?"}, "raw string", 42])
    return {"role": role, "content": rng.choice(["文本", None, ""])}


@pytest.mark.parametrize("seed", range(200))
def test_fuzzed_history_always_becomes_sendable(seed: int) -> None:
    rng = random.Random(seed)
    messages = [_random_message(rng, index) for index in range(rng.randint(0, 12))]
    compat = DIALECTS[rng.choice(sorted(DIALECTS))]

    repaired, _ = repair_messages(messages, compat)  # type: ignore[arg-type]

    assert validate_invariants(repaired, compat) == []
    assert repaired, "修复后不能是空请求"


@pytest.mark.parametrize("seed", range(50))
def test_repair_is_idempotent(seed: int) -> None:
    rng = random.Random(seed + 1000)
    messages = [_random_message(rng, index) for index in range(rng.randint(1, 10))]

    once, _ = repair_messages(messages)  # type: ignore[arg-type]
    twice, second_repairs = repair_messages(once)

    assert twice == once
    assert second_repairs == []
