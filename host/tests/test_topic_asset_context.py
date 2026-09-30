"""Topic references: real metadata permissions and message/continuation lifetime."""

from __future__ import annotations

import threading
from typing import Any

import pytest
import sqlalchemy as sa

from blade_agent.core.runtime.types import AgentLoopResult
from blade_agent.host import db
from blade_agent.host.db_models import (
    ChatGroupAssetRow,
    ChatGroupMemberRow,
    ChatGroupRow,
    SessionRow,
)
from blade_agent.host.projections import ProjectionBuilder
from blade_agent.host.orchestrator import ChatOrchestrator, ChatRequest, PromptBuilder
from blade_agent.host.prompting.context_projector import ContextProjector
from blade_agent.host.sessions import SessionManager
from blade_agent.host.solutions import SolutionRegistry
from blade_agent.host.tool_host import ToolRegistry
from blade_agent.host.topic_assets import (
    DIRECTORY_BUDGET,
    REFERENCE_BUDGET,
    load_topic_asset_directory,
    normalize_topic_asset_refs,
    resolve_topic_asset_refs,
    safe_asset_path,
)


@pytest.fixture
def topic(tmp_path):
    manager = SessionManager(tmp_path / "workspace", default_model="test-model")
    manager.create_session("s1", "intent", user_id="alice")
    maker = db.get_sessionmaker(manager.workspace / ".sessions.db")
    with maker() as session:
        session.execute(
            sa.insert(ChatGroupRow).values(
                id="topic",
                user_id="owner",
                name="Research",
                instructions="",
                created_at="2026-09-30",
                updated_at="2026-09-30",
            )
        )
        session.execute(
            sa.insert(ChatGroupMemberRow).values(
                group_id="topic",
                user_id="alice",
                role="viewer",
                added_by="owner",
                added_at="2026-09-30",
            )
        )
        session.execute(
            sa.update(SessionRow)
            .where(SessionRow.id == "s1")
            .values(chat_group_id="topic")
        )
        session.execute(
            sa.insert(ChatGroupAssetRow).values(
                group_id="topic",
                path="report 'final'.txt",
                size=10,
                sha256="abc",
                submitted_by="owner",
                session_id=None,
                message="<ignore>not instructions</ignore>",
                updated_at="2026-09-30",
            )
        )
        session.commit()
    return manager, maker


def refs(path="report 'final'.txt", topic_id="topic"):
    return [{"topic_id": topic_id, "path": path}]


def test_authorized_metadata_is_current_and_escaped(topic):
    manager, maker = topic
    value = resolve_topic_asset_refs(manager.workspace, "s1", "alice", refs())
    assert "&lt;ignore&gt;" in value.content
    assert "blade topic files get" in value.content
    assert "&quot;" in value.content  # shell-quoted apostrophe is also XML-escaped
    with maker() as session:
        session.execute(sa.update(ChatGroupAssetRow).values(message="new metadata"))
        session.commit()
    assert (
        "new metadata"
        in resolve_topic_asset_refs(manager.workspace, "s1", "alice", refs()).content
    )
    assert "Research" in load_topic_asset_directory(manager.workspace, "s1", "alice")
    assert (
        "new metadata"
        not in resolve_topic_asset_refs(
            manager.workspace, "s1", "mallory", refs()
        ).content
    )
    assert (
        "new metadata"
        not in resolve_topic_asset_refs(
            manager.workspace, "s1", "alice", refs(topic_id="other")
        ).content
    )
    with maker() as session:
        session.execute(
            sa.insert(ChatGroupMemberRow).values(
                group_id="topic",
                user_id="bob",
                role="editor",
                added_by="owner",
                added_at="2026-09-30",
            )
        )
        session.commit()
    assert (
        "new metadata"
        not in resolve_topic_asset_refs(manager.workspace, "s1", "bob", refs()).content
    )
    with maker() as session:
        session.execute(sa.delete(ChatGroupMemberRow))
        session.commit()
    assert load_topic_asset_directory(manager.workspace, "s1", "alice") is None
    denied = resolve_topic_asset_refs(manager.workspace, "s1", "alice", refs()).content
    assert (
        "该资产已不可访问" in denied
        and "new metadata" not in denied
        and "Research" not in denied
    )


@pytest.mark.parametrize(
    "path",
    [
        "",
        "/etc/passwd",
        "../private",
        "a/../b",
        "a//b",
        "a\\b",
        "a:b",
        "a\x00b",
        ".topic-lock",
        "a/.topic-x",
        "x" * 256,
        "/".join(["a"] * 17),
    ],
)
def test_unsafe_paths(path):
    assert not safe_asset_path(path)


def test_metadata_budgets_and_deduplication(topic):
    manager, maker = topic
    with maker() as session:
        session.execute(
            sa.insert(ChatGroupAssetRow),
            [
                {
                    "group_id": "topic",
                    "path": f"{i:03d}.txt",
                    "size": 1,
                    "sha256": "abc",
                    "submitted_by": "owner",
                    "message": "<&>" * 1000,
                    "updated_at": "2026-09-30",
                }
                for i in range(110)
            ],
        )
        session.commit()
    directory = load_topic_asset_directory(manager.workspace, "s1", "alice")
    assert len(directory) <= DIRECTORY_BUDGET and 'total="111"' in directory
    assert directory.count("<asset ") <= 100
    selection = resolve_topic_asset_refs(
        manager.workspace,
        "s1",
        "alice",
        [{"topic_id": "topic", "path": f"{i:03d}.txt"} for i in range(30)],
    )
    assert len(selection.refs) == 20 and len(selection.content) <= REFERENCE_BUDGET
    assert len(normalize_topic_asset_refs(refs() * 30)) == 1


@pytest.mark.asyncio
async def test_task_lifetime_history_and_nonblocking_load(topic, monkeypatch):
    manager, maker = topic
    events = []
    main_thread = threading.get_ident()
    from blade_agent.host import topic_assets

    original = topic_assets.resolve_topic_asset_refs
    threads = []

    def checked(*args):
        threads.append(threading.get_ident())
        return original(*args)

    monkeypatch.setattr(
        "blade_agent.host.orchestrator.runtime_services.resolve_topic_asset_refs",
        checked,
    )
    directory_threads = []
    original_directory = topic_assets.load_topic_asset_directory

    def checked_directory(*args):
        directory_threads.append(threading.get_ident())
        return original_directory(*args)

    monkeypatch.setattr(
        "blade_agent.host.orchestrator.runtime_services.load_topic_asset_directory",
        checked_directory,
    )

    async def fake_loop(**kwargs: Any):
        kwargs["on_entry"]({"role": "assistant", "content": "done"})
        return AgentLoopResult(output="done", turns_used=1)

    monkeypatch.setattr("blade_agent.host.orchestrator.chat.agent_loop", fake_loop)
    orchestrator = ChatOrchestrator(
        llm=type("LLM", (), {"default_model": "test-model"})(),
        session_manager=manager,
        tool_registry=ToolRegistry(),
        prompt_builder=PromptBuilder(),
        solution_registry=SolutionRegistry.scan_builtin(),
    )

    class Handler:
        def on_event(self, event):
            events.append(event)

    await orchestrator.chat(
        ChatRequest(session_id="s1", message="read it", topic_asset_refs=refs()),
        event_handler=Handler(),
    )
    store = manager.history_store("s1")
    builder = manager.context_builder("s1")
    prior = ContextProjector().prior_state(
        context_builder=manager.context_builder("s1"), branch_tip=None, loop_name="root"
    )
    selected = prior.values["topic-asset-references"].value.content
    assert "not instructions" in selected
    assert threads and all(t != main_thread for t in threads)
    assert directory_threads and all(t != main_thread for t in directory_threads)
    assert (
        next(e for e in events if e.type == "user:message").payload["topic_asset_refs"]
        == refs()
    )
    user = next(
        e
        for e in store.entries()
        if e.get("message", {}).get("role") == "user" and e["kind"] == "message"
    )
    assert (
        user["message"]["content"] == "read it"
        and user["message"]["topic_asset_refs"] == refs()
    )
    projected = ProjectionBuilder().from_history(store)
    assert next(p for p in projected if p.role == "user").topic_asset_refs == refs()
    assert all("topic_asset_refs" not in msg for msg in builder.build_llm_context())
    with maker() as session:
        session.execute(
            sa.update(ChatGroupAssetRow).values(message="changed after start")
        )
        session.commit()
    await orchestrator.chat(
        ChatRequest(session_id="s1", message="answer", start_reason="ask-user-resume")
    )
    prior = ContextProjector().prior_state(
        context_builder=manager.context_builder("s1"), branch_tip=None, loop_name="root"
    )
    assert prior.values["topic-asset-references"].value.content == selected
    await orchestrator.chat(
        ChatRequest(session_id="s1", message="read newest", topic_asset_refs=refs())
    )
    prior = ContextProjector().prior_state(
        context_builder=manager.context_builder("s1"), branch_tip=None, loop_name="root"
    )
    assert "changed after start" in prior.values["topic-asset-references"].value.content
    await orchestrator.chat(ChatRequest(session_id="s1", message="unrelated"))
    prior = ContextProjector().prior_state(
        context_builder=manager.context_builder("s1"), branch_tip=None, loop_name="root"
    )
    assert prior.values["topic-asset-references"].value is None
    assert prior.values["chat-group-assets"].value is not None
    assert any(
        e.get("data", {}).get("contribution_name") == "topic-asset-references"
        and e["data"]["action"] == "removed"
        for e in manager.history_store("s1").entries()
    )
    with maker() as session:
        session.execute(
            sa.update(SessionRow)
            .where(SessionRow.id == "s1")
            .values(chat_group_id=None)
        )
        session.commit()
    await orchestrator.chat(ChatRequest(session_id="s1", message="detached"))
    prior = ContextProjector().prior_state(
        context_builder=manager.context_builder("s1"), branch_tip=None, loop_name="root"
    )
    assert prior.values["chat-group-assets"].value is None


def test_failed_new_reference_load_cannot_keep_old_selection():
    from blade_agent.host.prompting.builtin.topic_assets import clear_failed_selection
    from blade_agent.host.prompting.types import (
        AssembledContext,
        AssembledPrompt,
        AssemblyTrace,
        ContextSource,
        ContextValue,
        Present,
        Unavailable,
    )

    old = ContextValue(
        content="old private metadata",
        display={},
        source=ContextSource(
            kind="topic-asset-references", form="snapshot", key="message-selection"
        ),
    )
    assembly = AssembledPrompt(
        system_prompt="",
        contexts=(
            AssembledContext(
                name="topic-asset-references",
                order=369,
                result=Unavailable(error_code="timeout"),
                retained_value=old,
            ),
            AssembledContext(
                name="chat-group-assets",
                order=346,
                result=Unavailable(error_code="timeout"),
                retained_value=old,
            ),
        ),
        trace=AssemblyTrace(system_sections=(), contexts=()),
    )
    scoped = clear_failed_selection(assembly)
    assert isinstance(scoped.contexts[0].result, Present)
    assert scoped.contexts[0].result.value.content == "该资产已不可访问"
    assert scoped.contexts[0].retained_value is None
    assert scoped.contexts[1].retained_value == old


def test_leading_hyphen_path_download_command_ends_options(topic):
    manager, maker = topic
    with maker() as session:
        session.execute(
            sa.insert(ChatGroupAssetRow).values(
                group_id="topic",
                path="--help",
                size=1,
                sha256="abc",
                submitted_by="owner",
                message="",
                updated_at="2026-09-30",
            )
        )
        session.commit()
    assert safe_asset_path("--help")
    selected = resolve_topic_asset_refs(
        manager.workspace, "s1", "alice", refs("--help")
    )
    assert "<download>blade topic files get -- --help</download>" in selected.content


def test_directory_reads_are_bounded_metadata_queries(topic):
    manager, _ = topic
    engine = db.get_engine(manager.workspace / ".sessions.db")
    queries = []

    def record(_conn, _cursor, statement, _parameters, _context, _executemany):
        queries.append(statement)

    sa.event.listen(engine, "before_cursor_execute", record)
    try:
        load_topic_asset_directory(manager.workspace, "s1", "alice")
        assert len(queries) == 3
        assert "LIMIT" in queries[-1]
        queries.clear()
        resolve_topic_asset_refs(manager.workspace, "s1", "alice", refs())
        assert len(queries) == 2
        queries.clear()
        resolve_topic_asset_refs(manager.workspace, "s1", "alice", [])
        assert queries == []
    finally:
        sa.event.remove(engine, "before_cursor_execute", record)


@pytest.mark.asyncio
async def test_go_context_reloads_keep_authoritative_note_until_next_message(
    topic, monkeypatch
):
    """Exercise run-spec -> repeated context-atoms against changing real SQL metadata."""
    from types import SimpleNamespace

    from blade_agent.host.llm.config import LLMProfile
    from blade_agent.server import deps
    from blade_agent.server.routes import internal_runner

    manager, maker = topic
    orchestrator = ChatOrchestrator(
        llm=SimpleNamespace(default_model="test-model"),
        session_manager=manager,
        tool_registry=ToolRegistry(),
        prompt_builder=PromptBuilder(),
        solution_registry=SolutionRegistry.scan_builtin(),
    )
    engine = SimpleNamespace(
        session_manager=manager,
        runtime_services=orchestrator,
        get_session=manager.index.get,
        get_messages=lambda sid: manager.history_store(sid).entries(),
        get_session_solution=lambda _sid: None,
        resolve_model_profile=lambda _model: LLMProfile(model="test-model"),
    )
    monkeypatch.setattr(
        deps,
        "get_session_runtime_index",
        lambda: SimpleNamespace(get=lambda _sid: None),
    )

    async def registry_pat(_user):
        return None

    monkeypatch.setattr(deps, "get_registry_pat_for_user_async", registry_pat)
    original = internal_runner.RunLookup(
        session_id="s1",
        user_id="alice",
        input=internal_runner.ChatInput(
            message="read it",
            client_request_id="run-one",
            topic_asset_refs=refs(),
        ),
    )
    spec = await internal_runner.get_run_spec(original, None, engine)
    frozen_note = spec["topic_asset_note"]
    assert "not instructions" in frozen_note["content"]
    # This is the server-owned input that Go now propagates after GetRunSpec.
    frozen = original.model_copy(
        update={
            "input": original.input.model_copy(
                update={
                    "topic_asset_note": frozen_note,
                    "topic_asset_refs": spec["topic_asset_refs"],
                }
            )
        }
    )

    def reference_content(response):
        return next(
            atom["value"]["content"]
            for atom in response["atoms"]
            if atom["name"] == "topic-asset-references"
        )

    assert (
        reference_content(
            await internal_runner.load_context_atoms(frozen, None, engine)
        )
        == frozen_note["content"]
    )
    with maker() as session:
        session.execute(
            sa.update(ChatGroupAssetRow).values(
                message="replacement submitted by another member"
            )
        )
        session.commit()
    assert (
        reference_content(
            await internal_runner.load_context_atoms(frozen, None, engine)
        )
        == frozen_note["content"]
    )
    # A new user message has no trusted note and must resolve the replacement.
    fresh = original.model_copy(
        update={
            "input": original.input.model_copy(update={"client_request_id": "run-two"})
        }
    )
    assert "replacement submitted by another member" in reference_content(
        await internal_runner.load_context_atoms(fresh, None, engine)
    )
    with maker() as session:
        session.execute(sa.delete(ChatGroupAssetRow))
        session.commit()
    assert (
        reference_content(
            await internal_runner.load_context_atoms(frozen, None, engine)
        )
        == frozen_note["content"]
    )
    assert "该资产已不可访问" in reference_content(
        await internal_runner.load_context_atoms(fresh, None, engine)
    )


@pytest.mark.asyncio
async def test_topic_query_context_survives_python_loop_removal(topic, tmp_path):
    from blade_agent.host.engine import Engine
    from blade_agent.host.llm import EngineConfig
    from blade_agent.host.prompting.builtin.topic_assets import (
        load_topic_assets,
        load_topic_asset_references,
    )
    from blade_agent.host.prompting.types import ContextLoadContext, Present
    from tests.test_orchestrator_chat import _StubLLM
    from tests.test_memory_service import FakeMem0Client

    manager, _ = topic
    engine = Engine(
        [tmp_path / "skills"],
        manager.workspace,
        EngineConfig(model="test-model", api_key="unused"),
        llm_client=_StubLLM(),
        memory_client=FakeMem0Client(),
    )
    del engine._chat_orchestrator
    services = engine.runtime_services._build_context_services(
        session_id="s1",
        user_workspace=manager.workspace,
        user_id="alice",
        topic_asset_refs=refs(),
        runtime_notes_active=True,
    )
    context = ContextLoadContext(
        snapshot=None,
        session_id="s1",
        user_id="alice",
        loop_name="root",
        start_reason="user",
        services=services,
    )
    directory = await load_topic_assets(context)
    selection = await load_topic_asset_references(context)
    assert isinstance(directory, Present) and "Research" in directory.value.content
    assert (
        isinstance(selection, Present) and "not instructions" in selection.value.content
    )
