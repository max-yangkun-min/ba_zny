"""The hard invariant: whatever broke last turn, the next request must be sendable."""

from __future__ import annotations

import json
import logging
import random
from typing import Any

import pytest

from blade_agent.host.llm.compat import DIALECTS, OpenAICompat
from blade_agent.host.llm.messages import prepare_messages_for_request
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


def test_context_merge_maps_entry_ids_and_shifts_multimodal_indices() -> None:
    messages = [
        {"role": "system", "content": "system"},
        {
            "role": "user",
            "content": "context-1",
            "_entry_id": "ctx-1",
            "_context": True,
            "source": {"key": "one"},
        },
        {
            "role": "user",
            "content": "context-2",
            "_entry_id": "ctx-2",
            "_context": True,
            "display": {"title": "two"},
        },
        {
            "role": "user",
            "content": "context-3",
            "_entry_id": "ctx-3",
            "_context": True,
            "revision": "sha256:three",
        },
        {
            "role": "user",
            "content": [
                {"type": "text", "text": "direct-user"},
                {
                    "type": "image_url",
                    "image_url": {"url": "https://example.test/image.png"},
                },
            ],
            "_entry_id": "user-4",
            "_image_part_indices": [1],
        },
    ]

    repaired, [repair] = repair_messages(messages)

    assert repair.as_dict() == {
        "kind": "user_messages_merged",
        "detail": "合并相邻的 4 条用户消息",
        "source_entry_ids": ["ctx-1", "ctx-2", "ctx-3", "user-4"],
        "output_index": 1,
    }
    assert repaired[1]["_image_part_indices"] == [2]
    assert repaired[1]["content"][0]["text"] == (
        "context-1\n\ncontext-2\n\ncontext-3"
    )
    assert repaired[1]["content"][1]["text"] == "direct-user"

    wire = prepare_messages_for_request(
        messages,
        OpenAICompat(supports_image_input=True),
    )
    assert wire[1]["content"][2]["type"] == "image_url"
    forbidden = {
        "_entry_id",
        "_context",
        "_image_part_indices",
        "source",
        "display",
        "revision",
    }
    assert all(forbidden.isdisjoint(message) for message in wire)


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


def test_empty_history_still_produces_a_sendable_request_without_error(
    caplog: pytest.LogCaptureFixture,
) -> None:
    with caplog.at_level(logging.ERROR, logger="blade_agent.host.llm.repair"):
        repaired, repairs = repair_messages([])

    assert repaired
    assert repaired[-1]["role"] == "user"
    assert [item.kind for item in repairs] == ["last_resort"]
    assert not caplog.records


def test_unrepairable_history_still_logs_error(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    monkeypatch.setattr(
        "blade_agent.host.llm.repair._last_resort",
        lambda _messages: [],
    )

    with caplog.at_level(logging.ERROR, logger="blade_agent.host.llm.repair"):
        repaired, repairs = repair_messages([])

    assert repaired == []
    assert [item.kind for item in repairs] == ["last_resort"]
    assert "could not satisfy invariants after last resort" in caplog.text
    assert "'kind': 'last_resort'" in caplog.text


def test_invalid_entries_are_dropped() -> None:
    messages = [
        {"role": "user", "content": "跑"},
        "not a message",
        {"role": "wizard", "content": "?"},
    ]

    repaired, repairs = repair_messages(messages)  # type: ignore[arg-type]

    assert [item["role"] for item in repaired] == ["user"]
    assert {item.kind for item in repairs} == {"drop_invalid_message"}


def test_message_and_tool_repairs_inherit_source_entry_ids() -> None:
    assistant = {
        "role": "assistant",
        "content": "",
        "_entry_id": "assistant-entry",
        "tool_calls": [
            {
                "id": "c1",
                "type": "function",
                "function": {"name": "Bash", "arguments": '{"command":"pwd",'},
            }
        ],
    }
    messages = [
        {"role": "wizard", "content": "?", "_entry_id": "invalid-entry"},
        {"role": "user", "content": "跑", "_entry_id": "user-entry"},
        assistant,
        {
            "role": "tool",
            "tool_call_id": "ghost",
            "content": "orphan",
            "_entry_id": "tool-entry",
        },
    ]

    _repaired, repairs = repair_messages(messages)

    by_kind = {repair.kind: repair for repair in repairs}
    assert by_kind["drop_invalid_message"].source_entry_ids == ("invalid-entry",)
    assert by_kind["tool_arguments_repaired"].source_entry_ids == ("assistant-entry",)
    assert by_kind["orphan_tool_result_dropped"].source_entry_ids == ("tool-entry",)
    assert by_kind["synthetic_tool_result"].source_entry_ids == ("assistant-entry",)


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


# Keep representative mixed histories; named regressions above protect concrete semantics.
@pytest.mark.parametrize("seed", (0, 1, 2, 3, 4, 8, 9, 10, 11, 15, 21, 24, 28, 42, 53))
def test_fuzzed_history_always_becomes_sendable(seed: int) -> None:
    rng = random.Random(seed)
    messages = [_random_message(rng, index) for index in range(rng.randint(0, 12))]
    compat = DIALECTS[rng.choice(sorted(DIALECTS))]

    repaired, _ = repair_messages(messages, compat)  # type: ignore[arg-type]

    assert validate_invariants(repaired, compat) == []
    assert repaired, "修复后不能是空请求"


@pytest.mark.parametrize("seed", (7, 12, 23, 32))
def test_repair_is_idempotent(seed: int) -> None:
    rng = random.Random(seed + 1000)
    messages = [_random_message(rng, index) for index in range(rng.randint(1, 10))]

    once, _ = repair_messages(messages)  # type: ignore[arg-type]
    twice, second_repairs = repair_messages(once)

    assert twice == once
    assert second_repairs == []


@pytest.mark.parametrize(
    ("messages", "stage", "source_ids"),
    [
        ([], "input", ()),
        (
            [{"role": "invalid", "content": "private", "_entry_id": "entry-1"}],
            "first_repair",
            ("entry-1",),
        ),
    ],
)
def test_last_resort_reports_synthetic_user_and_first_empty_stage(messages, stage, source_ids):
    from copy import deepcopy

    original = deepcopy(messages)
    repaired, repairs = repair_messages(messages)
    fallback = repairs[-1]
    assert fallback.kind == "last_resort"
    assert f"首次空列表阶段：{stage}" in fallback.detail
    assert "合成“请继续。”" in fallback.detail
    assert fallback.source_entry_ids == source_ids
    assert repaired == [{"role": "user", "content": "请继续。"}]
    assert messages == original


def test_preview_repair_does_not_report_a_sent_request(caplog):
    from blade_agent.host.llm.compat import DEFAULT_COMPAT

    with caplog.at_level(logging.WARNING):
        preview = prepare_messages_for_request([], DEFAULT_COMPAT)
    assert not caplog.records
    with caplog.at_level(logging.WARNING):
        sent = prepare_messages_for_request([], DEFAULT_COMPAT, for_send=True)
    assert sent == preview
    assert "normalized request copy (send)" in caplog.text
    assert "合成“请继续。”" in caplog.text
