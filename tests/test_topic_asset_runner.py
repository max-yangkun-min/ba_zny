"""Go runner preserves the frozen note, but never inherits old display selections."""

from __future__ import annotations

import json
from types import SimpleNamespace

import pytest
from pydantic import ValidationError

from blade_agent.server.routes.internal_runner import (
    ChatInput,
    RunLookup,
    _resolve_run_input,
)
from blade_agent.server.socket_schemas import ChatSend
from blade_agent.server.socketio_chat_handlers import _queued_message_text


REFS = [{"topic_id": "topic", "path": "report.txt"}]
NOTE = {"refs": REFS, "content": "frozen metadata"}


def test_runner_resume_freezes_note_and_new_message_clears(tmp_path):
    (tmp_path / "session.jsonl").write_text(
        json.dumps(
            {
                "kind": "run_start",
                "run_id": "original",
                "run_spec": {
                    "message": "first",
                    "start_reason": "user",
                    "topic_asset_refs": REFS,
                    "topic_asset_note": NOTE,
                },
            }
        )
        + "\n"
    )
    engine = SimpleNamespace(
        get_session=lambda _: SimpleNamespace(user_id="alice", is_headless=False),
        session_manager=SimpleNamespace(
            history_dir=lambda _: tmp_path,
            history_store=lambda _: SimpleNamespace(active_branch=None),
        ),
    )
    resumed = _resolve_run_input(
        engine,
        RunLookup(
            session_id="s1",
            user_id="alice",
            input=ChatInput(message="answer", start_reason="ask-user-resume"),
        ),
    )
    assert resumed.topic_asset_note == NOTE
    assert resumed.topic_asset_refs == []
    next_message = _resolve_run_input(
        engine,
        RunLookup(
            session_id="s1", user_id="alice", input=ChatInput(message="unrelated")
        ),
    )
    assert next_message.topic_asset_note is None and next_message.topic_asset_refs == []


def test_socket_accepts_structured_identity_but_not_frozen_metadata():
    data = ChatSend.model_validate(
        {
            "session_id": "s1",
            "message": "hello",
            "topic_asset_refs": REFS,
            "topic_asset_note": NOTE,
        }
    ).model_dump()
    assert data["topic_asset_refs"] == REFS
    assert "topic_asset_note" not in data
    assert ChatSend(session_id="s1", message="new").topic_asset_refs == []


def test_references_cannot_enter_text_only_queue():
    options = dict(
        server_initiated=False,
        has_resume_payload=False,
        waiting_for_input=False,
        headless=False,
        message="hello",
        askuser_answer=None,
        whatif=None,
        replay_decision=None,
        kb_ids=[],
        kb_selection_declared=False,
        runtime_env=None,
        app_context=None,
        output_schema=None,
    )
    assert _queued_message_text(**options) == "hello"
    assert _queued_message_text(**options, topic_asset_refs=REFS) is None


@pytest.mark.asyncio
async def test_go_child_inherits_root_selection_even_with_explicit_kb_note(
    tmp_path, monkeypatch
):
    from blade_agent.host.prompting.context_projector import ContextProjector
    from blade_agent.host.prompting.types import (
        AssembledContext,
        ContextServices,
        ContextSource,
        ContextValue,
        Present,
    )
    from blade_agent.host.sessions import SessionManager
    from blade_agent.server.routes import internal_runner
    from blade_agent.server import deps

    manager = SessionManager(tmp_path / "workspace", default_model="test")
    from tests._helpers.history import bind_offline_history
    bind_offline_history(manager)
    manager.create_session("s1", "intent", user_id="alice")
    atom = AssembledContext(
        name="topic-asset-references",
        order=369,
        result=Present(
            ContextValue(
                content=NOTE["content"],
                source=ContextSource(
                    kind="topic-asset-references",
                    form="snapshot",
                    key="message-selection",
                    data={"refs": REFS, "replace_contribution": True},
                ),
                display={},
            )
        ),
    )
    projection = ContextProjector().project(
        session_id="s1",
        context_builder=manager.context_builder("s1"),
        expected=(atom,),
        branch_tip=None,
    )
    for entry in projection.history_entries:
        manager.history_store("s1").append(entry)
    captured = {}

    def services(**kwargs):
        captured.update(kwargs)
        return ContextServices()

    async def assemble(_prompt, _load):
        return SimpleNamespace(contexts=())

    async def registry_pat(_user):
        return None

    monkeypatch.setattr(deps, "get_registry_pat_for_user_async", registry_pat)
    engine = SimpleNamespace(
        session_manager=manager,
        get_session=manager.index.get,
        get_session_solution=lambda _: None,
        runtime_services=SimpleNamespace(
            _build_context_services=services,
            _complete_prompt_assembly=assemble,
            _memory_store=None,
        ),
    )
    prompt = SimpleNamespace(
        assemble_context=SimpleNamespace(
            workspace=SimpleNamespace(host_path=tmp_path), shared={}
        )
    )
    lookup = RunLookup(
        session_id="s1",
        user_id="alice",
        input=ChatInput(kb_note={"kb_ids": [3], "content": "kb"}),
    )
    await internal_runner._assemble_context(
        engine, lookup, prompt, "child task", "agent:child", None, "child-start"
    )
    assert captured["topic_asset_note"].to_dict() == NOTE


@pytest.mark.parametrize(
    "topic_fields",
    [
        {},
        {"topic_asset_refs": []},
        {"topic_asset_note": None},
        {"topic_asset_refs": [], "topic_asset_note": None},
        {"topic_asset_refs": REFS, "topic_asset_note": NOTE},
    ],
    ids=["missing", "empty-refs", "null-note", "explicit-empty", "selected"],
)
def test_topic_input_wire_preserves_declared_fields_and_serialization_options(
    topic_fields,
):
    # Added optional inputs must not materialize in an older wire request;
    # supplied false, empty and null values retain their existing meanings.
    supplied = {"message": "read it", "thinking_override": False, **topic_fields}
    parsed = ChatInput.model_validate(supplied)
    baseline = ChatInput(message="read it", thinking_override=False).model_dump()
    assert "topic_asset_refs" not in baseline and "topic_asset_note" not in baseline
    expected = {**baseline, **topic_fields}
    assert parsed.model_dump() == expected
    assert json.loads(parsed.model_dump_json()) == expected
    lookup = RunLookup(session_id="s1", user_id="alice", input=parsed)
    assert lookup.model_dump()["input"] == expected
    assert json.loads(lookup.model_dump_json())["input"] == expected
    assert parsed.model_dump(exclude_unset=True) == supplied
    assert lookup.model_dump(exclude_unset=True)["input"] == supplied
    assert parsed.model_dump(exclude_defaults=True) == {
        "message": "read it",
        "thinking_override": False,
        **{
            key: value
            for key, value in topic_fields.items()
            if value is not None and value != []
        },
    }
    assert parsed.model_dump(round_trip=True) == expected
    assert parsed.model_dump(exclude_none=True) == {
        key: value for key, value in expected.items() if value is not None
    }
    assert (
        parsed.model_dump(exclude={"topic_asset_refs", "topic_asset_note"}) == baseline
    )
    assert parsed.model_dump(
        include={"topic_asset_refs", "topic_asset_note", "thinking_override"}
    ) == {"thinking_override": False, **topic_fields}
    # Runtime defaults remain available without becoming new wire fields.
    if "topic_asset_refs" not in topic_fields:
        assert parsed.topic_asset_refs == []
    if "topic_asset_note" not in topic_fields:
        assert parsed.topic_asset_note is None


def test_authoritative_note_model_copy_is_declared_and_serialized():
    original = ChatInput(message="read it", topic_asset_refs=REFS)
    frozen = original.model_copy(update={"topic_asset_note": NOTE})
    assert "topic_asset_note" not in original.model_dump()
    assert frozen.model_dump(exclude_unset=True) == {
        "message": "read it",
        "topic_asset_refs": REFS,
        "topic_asset_note": NOTE,
    }
    assert (
        json.loads(
            RunLookup(session_id="s1", user_id="alice", input=frozen).model_dump_json()
        )["input"]["topic_asset_note"]
        == NOTE
    )


def test_topic_input_null_refs_remain_invalid():
    with pytest.raises(ValidationError, match="topic_asset_refs"):
        ChatInput.model_validate({"message": "read it", "topic_asset_refs": None})


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "topic_fields",
    [
        {},
        {"topic_asset_refs": [], "topic_asset_note": None},
        {"topic_asset_refs": REFS, "topic_asset_note": NOTE},
    ],
    ids=["missing", "empty", "frozen"],
)
async def test_unified_start_run_delivers_topic_fields_to_query_model(
    tmp_path, topic_fields
):
    from unittest.mock import AsyncMock

    from blade_agent.server import runner_dispatch, service_auth

    assert ChatInput is runner_dispatch.ChatInput
    service_auth.configure(tmp_path)
    transport = SimpleNamespace(eval=AsyncMock())
    engine = SimpleNamespace(get_session=lambda _sid: SimpleNamespace(user_id="alice"))
    fields = {"message": "read it", "thinking_override": False, **topic_fields}
    await runner_dispatch.submit_run(
        engine, transport, session_id="s1", user_id="alice", input=ChatInput(**fields)
    )
    payload = json.loads(transport.eval.call_args.args[-1])
    assert payload["input"] == fields
    lookup = RunLookup.model_validate(
        {
            "session_id": payload["session_id"],
            "user_id": payload["user_id"],
            "input": payload["input"],
        }
    )
    assert lookup.input.model_dump(exclude_unset=True) == fields
