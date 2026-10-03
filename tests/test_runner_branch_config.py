"""Real Go history/loop and Python Engine agree on branch continuation inputs."""
from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from blade_agent.host.llm import EngineConfig
from blade_agent.host.sessions import SessionManager
from blade_agent.server import deps
from blade_agent.server.routes import internal_runner
from tests._helpers.history import bind_offline_history
from tests._helpers.replay import (
    go_replay_baseline_binary as go_replay_baseline_binary,
    make_context_engine,
    run_go_context_turn,
)

pytestmark = [pytest.mark.process, pytest.mark.asyncio, pytest.mark.usefixtures("offline_model_metadata")]
SCHEMA = {"type": "object", "properties": {"result": {"type": "string"}}}


def _engine(tmp_path, monkeypatch):
    manager = SessionManager(tmp_path / "workspace", default_model="base")
    bind_offline_history(manager)
    manager.create_session("s1", "branch config", user_id="alice", memory_enabled=False)
    engine = make_context_engine(tmp_path, manager)
    engine.apply_model_configs([
        EngineConfig(model=name, model_auth_mode="fixed_key", api_key=f"private-{name}",
                     supports_vision=False, thinking_request_format="qwen_enable_thinking")
        for name in ("base", "chosen", "sibling", "empty")
    ], default_model="base")
    monkeypatch.setattr(deps, "get_session_runtime_index", lambda: SimpleNamespace(get=lambda _: None))
    monkeypatch.setattr(internal_runner, "_registry_token", AsyncMock(return_value=None))
    monkeypatch.setattr(deps, "compose_blade_cli_env", lambda *_args, **_kw: {})
    return engine


def _entries(engine):
    return [json.loads(line) for line in (engine.session_manager.history_dir("s1") / "session.jsonl").read_text().splitlines()]


async def _write(binary, engine, action, *, target="", records=()):
    process = await asyncio.create_subprocess_exec(
        str(binary), stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
    )
    stdout, stderr = await asyncio.wait_for(process.communicate(json.dumps({
        "Workspace": str(engine.session_manager.workspace), "SessionID": "s1",
        "HistoryAction": action, "Target": target, "Records": records,
    }).encode()), 10)
    assert process.returncode == 0, stdout.decode() + stderr.decode()


@pytest.mark.parametrize("headless", [False, True], ids=["interactive", "headless"])
@pytest.mark.parametrize("selection", ["explicit", "select", "truncate", "partial"])
async def test_sibling_branch_continuation_reaches_model_with_its_own_config(
    tmp_path, monkeypatch, go_replay_baseline_binary, headless, selection,
):
    engine = _engine(tmp_path, monkeypatch)
    binary = go_replay_baseline_binary
    await run_go_context_turn(engine, binary, "s1", "root", "root reply", monkeypatch)
    root = engine.session_manager.history_store("s1").active_branch
    chosen = {"branch_tip": root, "headless": headless, "model_override": "chosen",
              "output_schema": SCHEMA if headless else None, "thinking_override": False,
              "reasoning_level_override": "off"}
    await run_go_context_turn(engine, binary, "s1", "chosen task", "chosen reply", monkeypatch, run_input=chosen)
    tip = engine.session_manager.history_store("s1").active_branch
    if selection == "partial":
        tip = next(e["id"] for e in _entries(engine) if e.get("message", {}).get("content") == "chosen task")
    await run_go_context_turn(engine, binary, "s1", "sibling task", "sibling reply", monkeypatch, run_input={
        "branch_tip": root, "headless": not headless, "model_override": "sibling",
        "output_schema": None if headless else SCHEMA, "thinking_override": True,
        "reasoning_level_override": "high",
    })
    # Both Go runs froze exactly the same pre-run anchor; the later sibling is
    # retained by checkout, and its controls survive even destructive truncate.
    starts = [e for e in _entries(engine) if e["kind"] == "run_start"]
    assert starts[-1]["run_spec"]["branch_tip"] == starts[-2]["run_spec"]["branch_tip"] == root
    if selection != "explicit":
        await _write(binary, engine, "select" if selection == "partial" else selection, target=tip)
    continuation = {"start_reason": "background-completion"}
    if selection == "explicit":
        continuation["branch_tip"] = tip
    lookup = internal_runner.RunLookup(session_id="s1", user_id="alice", input=internal_runner.ChatInput(**continuation))
    spec = await asyncio.to_thread(internal_runner._run_spec, engine, lookup)
    assert spec["model"] == "chosen"
    assert spec["headless"] is headless
    assert spec["output_schema"] == chosen["output_schema"]
    assert spec["thinking_override"] is False
    assert spec["reasoning_level_override"] == "off"
    credential = await internal_runner.get_credential(lookup, None, engine)
    assert credential["llm_api_key"] == "private-chosen"
    result = await run_go_context_turn(engine, binary, "s1", None, "continued", monkeypatch, run_input=continuation)
    assert result["model"] == "chosen"
    assert result["thinking"] == {"enable_thinking": False}
    tools = {tool["function"]["name"]: tool["function"] for tool in result["tools"]}
    assert ("submit_result" in tools) is headless
    assert ("AskUserQuestion" in tools) is not headless
    if headless:
        assert tools["submit_result"]["parameters"]["properties"]["result"] == SCHEMA["properties"]["result"]
    assert "private-" not in json.dumps(_entries(engine))


@pytest.mark.parametrize("case,expected", [
    ("no-output", "empty"), ("after-selection", "empty"),
    ("before-selection", "chosen"), ("foreign-end", "chosen"),
    ("ancestor-only", "chosen"), ("erased-output", "chosen"),
    ("replay-after-selection", "chosen"), ("stale-frozen-anchor", "chosen"),
    ("manual-and-annotation", "chosen"), ("legacy", "base"),
    ("stale-zero-output", "empty"), ("step-advanced", "chosen"),
    ("zero-with-annotations", "empty"), ("manual-between-runs", "empty"),
    ("legacy-invalid", "base"),
])
async def test_continuation_run_ownership_boundaries(tmp_path, monkeypatch, go_replay_baseline_binary, case, expected):
    engine = _engine(tmp_path, monkeypatch)
    binary = go_replay_baseline_binary
    records = [{"kind": "message", "id": "root", "message": {"role": "user", "content": "legacy task"}}]
    if case not in {"legacy", "legacy-invalid"}:
        records += [
            {"kind": "run_start", "run_id": "chosen", "run_spec": {
                "branch_tip": "stale" if case == "stale-frozen-anchor" else "root",
                "model": "chosen", "thinking_override": False,
            }},
        ]
        if case == "foreign-end":
            records += [{"kind": "run_end", "run_id": "another", "status": "failed"}]
        records += [
            {"kind": "message", "id": "chosen", "parent_id": "root", "message": {"role": "assistant", "content": "chosen"}},
            {"kind": "run_end", "run_id": "chosen", "status": "completed"},
        ]
    if case == "after-selection":
        records += [{"kind": "rewind_marker", "target_id": "chosen"}]
    if case in {"no-output", "after-selection", "before-selection", "ancestor-only", "erased-output", "replay-after-selection", "stale-zero-output", "step-advanced", "zero-with-annotations"}:
        records += [
            {"kind": "run_start", "run_id": "empty", "run_spec": {
                "branch_tip": "root" if case in {"ancestor-only", "stale-zero-output"} else "chosen", "model": "empty",
            }},
            {"kind": "run_end", "run_id": "empty", "status": "interrupted"},
        ]
    if case == "zero-with-annotations":
        records[-1:-1] = [
            {"kind": "run_rejected", "run_id": "foreign", "reason": "busy"},
            {"kind": "turn_timing", "id": "annotation"},
        ]
    if case in {"stale-zero-output", "step-advanced"}:
        records[-1:-1] = [
            {"kind": "step_start", "run_id": "empty", "step_index": 0, "branch_tip": "chosen"},
            {"kind": "step_end", "run_id": "empty", "step_index": 0,
             "branch_tip": "advanced" if case == "step-advanced" else "chosen"},
        ]
    if case == "erased-output":
        records.insert(-1, {"kind": "message", "id": "erased", "parent_id": "chosen",
                            "message": {"role": "assistant", "content": "erased"}})
    if case in {"before-selection", "replay-after-selection"}:
        records += [{"kind": "rewind_marker", "target_id": "chosen"}]
    if case == "replay-after-selection":
        records += [{"kind": "message", "id": "replayed", "parent_id": "chosen", "message": {"role": "user", "content": "replayed"}}]
    if case in {"manual-and-annotation", "manual-between-runs"}:
        records += [
            {"kind": "run_start", "run_id": "manual", "run_spec": {"branch_tip": "chosen", "model": "empty", "start_reason": "manual-compaction"}},
            {"kind": "compaction", "id": "compact", "parent_id": "chosen"},
            {"kind": "run_end", "run_id": "manual", "status": "completed", "compaction_run": True},
            {"kind": "run_start", "run_id": "abandoned", "run_spec": {"branch_tip": "root", "model": "empty"}},
            {"kind": "turn_timing", "id": "annotation"},
            {"kind": "run_end", "run_id": "abandoned", "status": "completed"},
        ]
    if case == "manual-between-runs":
        records += [
            {"kind": "run_start", "run_id": "last", "run_spec": {"branch_tip": "compact", "model": "empty"}},
            {"kind": "message", "id": "last", "parent_id": "compact", "message": {"role": "assistant", "content": "last"}},
            {"kind": "run_end", "run_id": "last", "status": "completed"},
        ]
    if case == "legacy-invalid":
        records.insert(0, {"kind": "run_start", "run_spec": {"model": "sibling", "branch_tip": None}})
    await _write(binary, engine, "append", records=records)
    if case == "erased-output":
        await _write(binary, engine, "truncate", target="chosen")
    if case == "legacy":
        # Legacy history has no frozen run. A partially written final row is
        # ignored by both readers; configuration comes from the live session.
        with (engine.session_manager.history_dir("s1") / "session.jsonl").open("a") as stream:
            stream.write('{"kind":"run_start"')
    lookup = internal_runner.RunLookup(session_id="s1", user_id="alice", input=internal_runner.ChatInput(start_reason="ask-user-resume"))
    spec = await asyncio.to_thread(internal_runner._run_spec, engine, lookup)
    assert spec["model"] == expected
