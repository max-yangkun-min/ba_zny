"""Root Context contracts through authenticated Python queries and Go JSONL writes."""

from pathlib import Path

import pytest

from tests._helpers.history import bind_offline_history
from tests._helpers.replay import (
    go_replay_baseline_binary as go_replay_baseline_binary,
    make_context_engine,
    run_go_context_turn,
)
from blade_agent.host.orchestrator import PromptBuilder
from blade_agent.host.prompting.registry import PromptRegistry
from blade_agent.host.prompting.types import (
    Absent,
    ContextSource,
    ContextValue,
    Present,
)
from blade_agent.host.sessions import SessionManager


@pytest.mark.process
@pytest.mark.asyncio
@pytest.mark.parametrize("policy", ["refresh", "once"])
async def test_query_go_writer_deduplicates_and_recovers_failed_context(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    go_replay_baseline_binary: Path,
    policy: str,
) -> None:
    state = {"content": "first snapshot", "status": "present"}

    async def load(_context):
        if state["status"] == "fail":
            raise RuntimeError("fixture source unavailable")
        if state["status"] == "absent":
            return Absent()
        return Present(
            ContextValue(
                content=state["content"],
                source=ContextSource(kind="fixture", form="snapshot", key="stable"),
                display={"title": "fixture"},
            )
        )

    registry = PromptRegistry()
    registry.context(name="fixture", order=100, load=load, injection_policy=policy)
    manager = SessionManager(tmp_path / "workspace", default_model="test-model")
    bind_offline_history(manager)
    manager.create_session("runtime", "fixture", user_id="user-1")
    engine = make_context_engine(
        tmp_path, manager, prompt_builder=PromptBuilder(registry=registry.freeze())
    )

    async def turn(message):
        return await run_go_context_turn(
            engine, go_replay_baseline_binary, "runtime", message, "done", monkeypatch
        )

    await turn("first")
    chain = manager.history_store("runtime").entries()
    assert [entry["kind"] for entry in chain] == ["context", "message", "message"]
    assert chain[1]["parent_id"] == chain[0]["id"]
    initial = chain[0]
    await turn("same")
    assert (
        len(
            [
                entry
                for entry in manager.history_store("runtime").entries()
                if entry["kind"] == "context"
            ]
        )
        == 1
    )
    state["status"] = "fail"
    failed = await turn("failed load")
    assert "first snapshot" in str(failed["messages"])
    assert (
        len(
            [
                entry
                for entry in manager.history_store("runtime").entries()
                if entry["kind"] == "context"
            ]
        )
        == 1
    )

    # Fold the complete previous branch out, then keep the loader unavailable.
    previous = manager.history_store("runtime").entries()
    manager.history_store("runtime").append(
        {
            "kind": "compaction",
            "loop_name": "root",
            "message": {
                "role": "user",
                "content": "<compaction-summary>summary</compaction-summary>",
            },
            "data": {
                "trigger": "manual",
                "summary_range": {
                    "start_entry_id": previous[0]["id"],
                    "end_entry_id": previous[-1]["id"],
                },
            },
        },
        branch_tip=previous[-1]["id"],
    )
    recovered = await turn("after compaction")
    chain = manager.history_store("runtime").entries()
    rebuilt = [entry for entry in chain if entry["kind"] == "context"][-1]
    assert rebuilt["data"]["reason"] == "rehydrated"
    assert rebuilt["data"]["revision"] == initial["data"]["revision"]
    assert rebuilt["data"]["full_content"] == "first snapshot"
    assert chain[-2]["parent_id"] == rebuilt["id"]
    assert "first snapshot" in str(recovered["messages"])
    assert str(recovered["messages"]).index("first snapshot") < str(
        recovered["messages"]
    ).index("after compaction")

    state.update(status="present", content="changed snapshot")
    changed = await turn("changed")
    if policy == "once":
        assert "changed snapshot" not in str(changed["messages"])
    else:
        assert "changed snapshot" in str(changed["messages"])
    state["status"] = "absent"
    await turn("remove")
    assert [
        entry
        for entry in manager.history_store("runtime").entries()
        if entry["kind"] == "context"
    ][-1]["data"]["action"] == "removed"
    state["status"] = "present"
    await turn("restore")
    assert [
        entry
        for entry in manager.history_store("runtime").entries()
        if entry["kind"] == "context"
    ][-1]["data"]["reason"] == "restored"


@pytest.mark.process
@pytest.mark.asyncio
async def test_mcp_secrets_stay_out_of_go_model_and_durable_history(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    go_replay_baseline_binary: Path,
) -> None:
    from tests.test_plugin_mcp_prompt_projection import TOOL_A, ready
    from blade_agent.host.resources.plugin_mcp_prompt import (
        render_plugin_mcp_capabilities_prompt,
    )

    snapshot = ready("acme-crm", "crm", [TOOL_A])
    content = render_plugin_mcp_capabilities_prompt([snapshot], selected={"acme-crm"})
    assert content and "contact_query" in content

    async def load(_context):
        return Present(
            ContextValue(
                content=content,
                source=ContextSource(
                    kind="plugin-mcp", form="snapshot", key="selected"
                ),
                display={},
            )
        )

    registry = PromptRegistry()
    registry.context(name="plugin-mcp", order=362, load=load)
    manager = SessionManager(tmp_path / "workspace", default_model="test-model")
    bind_offline_history(manager)
    manager.create_session("mcp", "fixture", user_id="user-1")
    engine = make_context_engine(
        tmp_path, manager, prompt_builder=PromptBuilder(registry=registry.freeze())
    )
    result = await run_go_context_turn(
        engine, go_replay_baseline_binary, "mcp", "list tools", "done", monkeypatch
    )
    history = manager.history_store("mcp").entries()
    assert "contact_query" in str(result["messages"])
    assert history[0]["kind"] == "context"
    raw = "\n".join(
        path.read_text() for path in manager.session_dir("mcp").rglob("*.jsonl")
    )
    assert raw, "Go writer produced no durable JSONL evidence"
    for secret in (
        "super-secret-token-123",
        "secret-key-456",
        "PLUGIN_BEARER_TOKEN",
        "secret.example.com",
    ):
        assert secret not in str(result["messages"])
        assert secret not in str(history)
        assert secret not in raw


@pytest.mark.process
@pytest.mark.asyncio
async def test_go_writer_orders_multiple_contexts_before_user(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    go_replay_baseline_binary: Path,
) -> None:
    registry = PromptRegistry()
    # Deliberately register out of order: the owning projector determines order.
    for order in (300, 100, 200):

        async def load(_context, order=order):
            return Present(
                ContextValue(
                    content=f"context-{order}",
                    source=ContextSource(
                        kind=f"fixture-{order}", form="snapshot", key=str(order)
                    ),
                    display={},
                )
            )

        registry.context(name=f"fixture-{order}", order=order, load=load)
    manager = SessionManager(tmp_path / "workspace", default_model="test-model")
    bind_offline_history(manager)
    manager.create_session("ordering", "fixture", user_id="user-1")
    engine = make_context_engine(
        tmp_path, manager, prompt_builder=PromptBuilder(registry=registry.freeze())
    )
    result = await run_go_context_turn(
        engine,
        go_replay_baseline_binary,
        "ordering",
        "direct user",
        "done",
        monkeypatch,
    )
    chain = manager.history_store("ordering").entries()
    assert [entry["kind"] for entry in chain] == [
        "context",
        "context",
        "context",
        "message",
        "message",
    ]
    assert [entry["data"]["order"] for entry in chain[:3]] == [100, 200, 300]
    assert chain[0].get("parent_id") is None
    for parent, child in zip(chain, chain[1:]):
        assert child["parent_id"] == parent["id"]
    # Provider normalization joins adjacent user-role messages; durable entries
    # remain separate and the model sees exactly the same ordered content.
    assert result["messages"][-1]["content"] == "\n\n".join(
        [
            *[entry["message"]["content"] for entry in chain[:3]],
            "direct user",
        ]
    )
    # Socket catch-up consumes the same durable IDs/content, with private fields stripped.
    published = [entry for entry in result["records"] if entry.get("kind") == "context"]
    assert [entry["id"] for entry in published] == [entry["id"] for entry in chain[:3]]
    assert [entry["message"] for entry in published] == [
        entry["message"] for entry in chain[:3]
    ]
    snapshots = [
        event["payload"]["turn"]
        for record in result["records"]
        for event in record.get("events", [])
        if event["type"] == "turn:snapshot"
        and event["payload"]["turn"]["kind"] == "context"
    ]
    assert [turn["turn_id"] for turn in snapshots] == [
        entry["id"] for entry in chain[:3]
    ]
    assert [turn["context_content"] for turn in snapshots] == [
        entry["message"]["content"] for entry in chain[:3]
    ]
    assert "full_content" not in str(snapshots)
