import pytest

from blade_agent.host.projections import ProjectionBuilder
from tests.projection_fixtures import event


class FakeStore:
    def __init__(self, entries, annotations=None):
        self._entries = entries
        self._annotations = annotations or []
        self.active_branch = entries[-1]["id"] if entries else None
        self.requested_tips = []

    def entries(self, *, branch_tip=None, materialize_external=True):
        self.requested_tips.append(branch_tip)
        return list(self._entries)

    def all_entries(self):
        return list(self._entries)

    def annotations(self):
        return list(self._annotations)


def message(entry_id: str, role: str = "user", content: str | None = None):
    return {
        "id": entry_id,
        "kind": "message",
        "loop_name": "root",
        "message": {"role": role, "content": content or entry_id},
    }


def test_history_projection_folds_native_final_and_attaches_followup() -> None:
    entries = [
        {
            **message("native-tools", "assistant", ""),
            "message": {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    {
                        "id": "tc-1",
                        "provider": "native",
                        "function": {"name": "Bash", "arguments": "{}"},
                    }
                ],
            },
        },
        message("native-final", "assistant", "done"),
    ]
    followup = {
        "kind": "post_chat_followup",
        "data": {
            "assistant_entry_id": "native-final",
            "recaption": "完成了",
            "suggestions": ["下一步", "下一步"],
            "final_artifacts": [{"target": "result.md", "label": "结果"}],
            "feedback_eligible": True,
        },
    }

    timing = {
        "kind": "turn_timing",
        "data": {
            "turn_id": "native-tools",
            "first_token_delivery_ms": 123,
        },
    }

    turns = ProjectionBuilder().from_history(FakeStore(entries, [timing, followup]))

    assert len(turns) == 1
    assert turns[0].id == "native-final"
    assert turns[0].turn_id == "native-final"
    assert turns[0].blocks[-1].content == "done"
    assert turns[0].first_token_delivery_ms == 123
    assert turns[0].post_chat_followup is not None
    assert turns[0].post_chat_followup.assistant_entry_id == "native-final"
    assert turns[0].post_chat_followup.suggestions == ["下一步"]
    assert turns[0].post_chat_followup.final_artifacts[0].target == "result.md"


@pytest.mark.parametrize(
    "result_entry",
    [
        {
            "id": "result-message",
            "kind": "message",
            "loop_name": "root",
            "message": {
                "role": "tool",
                "tool_call_id": "tc-1",
                "content": "plain failure",
                "_error": True,
            },
        },
        {
            "id": "result-entry",
            "kind": "tool_result",
            "loop_name": "root",
            "data": {
                "tool_call_id": "tc-1",
                "content": "plain failure",
                "is_error": True,
            },
        },
    ],
    ids=["tool-message", "tool-result"],
)
def test_history_projection_preserves_explicit_tool_error(result_entry) -> None:
    owner = {
        "id": "owner",
        "kind": "message",
        "loop_name": "root",
        "message": {
            "role": "assistant",
            "tool_calls": [
                {
                    "id": "tc-1",
                    "function": {"name": "Bash", "arguments": "{}"},
                }
            ],
        },
    }

    turns = ProjectionBuilder().from_history(FakeStore([owner, result_entry]))

    assert turns[0].tool_calls[0].status == "error"


def test_native_fold_preserves_zero_timing_metrics() -> None:
    owner = {
        "id": "native-tools",
        "kind": "message",
        "loop_name": "root",
        "message": {
            "role": "assistant",
            "_first_token_ms": 25,
            "_stream_duration_ms": 50,
            "tool_calls": [
                {
                    "id": "tc-1",
                    "provider": "native",
                    "function": {"name": "Bash", "arguments": "{}"},
                }
            ],
        },
    }
    final = message("native-final", "assistant", "done")
    final["message"]["_first_token_ms"] = 0
    final["message"]["_stream_duration_ms"] = 0

    turns = ProjectionBuilder().from_history(FakeStore([owner, final]))

    assert turns[0].first_token_ms == 0
    assert turns[0].stream_duration_ms == 0


@pytest.mark.parametrize("marker", [None, "_interrupted", "_error"])
def test_native_tool_only_fold_uses_terminal_turn_identity(marker: str | None) -> None:
    owner = {
        "id": "native-tools",
        "kind": "message",
        "loop_name": "root",
        "message": {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {
                    "id": "tc-1",
                    "provider": "native",
                    "function": {"name": "Bash", "arguments": "{}"},
                }
            ],
        },
    }
    terminal = message("native:tool-only", "assistant", "")
    if marker is not None:
        terminal["message"][marker] = True

    turns = ProjectionBuilder().from_history(FakeStore([owner, terminal]))

    assert len(turns) == 1
    assert turns[0].id == "native:tool-only"
    assert turns[0].turn_id == "native:tool-only"
    assert turns[0].tool_calls[0].id == "tc-1"
    assert turns[0].status == {
        None: "completed",
        "_interrupted": "interrupted",
        "_error": "failed",
    }[marker]


def test_compaction_fields_use_same_history_and_live_normalization() -> None:
    archived_tool_calls = [{"tool_call_id": "tc-1", "tool_name": "Read"}]
    history = ProjectionBuilder().from_history(
        FakeStore(
            [
                {
                    "id": "compaction-entry",
                    "kind": "compaction",
                    "loop_name": "root",
                    "message": {"role": "user", "content": "summary"},
                    "data": {
                        "compaction_id": "cmp-1",
                        "archived_tool_calls": archived_tool_calls,
                        "fallback_applied": True,
                        "failure_reason": "normalized failure",
                    },
                }
            ]
        )
    )[0]
    live = ProjectionBuilder().on_event(
        event(
            "compaction:error",
            seconds=1,
            payload={
                "loop_name": "root",
                "compaction_id": "cmp-1",
                "archived_tool_calls": archived_tool_calls,
                "failure_reason": "normalized failure",
            },
        )
    )

    assert live is not None
    assert (
        history.archived_tool_calls == live.archived_tool_calls == archived_tool_calls
    )
    assert history.failure_reason == live.failure_reason == "normalized failure"
