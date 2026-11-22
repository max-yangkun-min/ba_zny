"""Child Context preserves its pre-split retrieval-time memory hit policy.

Root dispatch now has a durable hit receipt. Child Context historically counted
on retrieval; this test makes that remaining side effect explicit rather than
claiming every domain query is read-only.
"""
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from blade_agent.host.memory.store import MemoryStore
from blade_agent.host.prompting.types import ContextServices
from blade_agent.server.routes import internal_runner


@pytest.mark.asyncio
async def test_child_context_requery_retains_existing_per_retrieval_hit_count(monkeypatch, tmp_path):
    store = MemoryStore(tmp_path / "memory.db")
    memory_id = store.add("experience", "Use the ledger", "source", user_id="alice")
    monkeypatch.setattr(internal_runner, "ContextBuilder", lambda _: object())
    monkeypatch.setattr(internal_runner.ContextProjector, "prior_state", lambda self, **kwargs: SimpleNamespace(values={}))
    monkeypatch.setattr(internal_runner, "_registry_token", AsyncMock(return_value=None))
    recalled = []
    async def assemble(prompt, load):
        recalled.append(await load.services.memory_recall(load))
        return SimpleNamespace(contexts=())
    runtime = SimpleNamespace(_memory_store=store, _build_context_services=lambda **kwargs: ContextServices(),
                              _complete_prompt_assembly=assemble)
    manager = SimpleNamespace(history_store=lambda _: object())
    engine = SimpleNamespace(runtime_services=runtime, session_manager=manager,
                             get_session=lambda _: SimpleNamespace(user_id="alice", memory_enabled=True, biz_role_id=None),
                             get_session_solution=lambda _: None)
    prompt = SimpleNamespace(assemble_context=SimpleNamespace(workspace=SimpleNamespace(host_path=tmp_path), shared={}))
    lookup = internal_runner.ChildSpecLookup(session_id="s", user_id="alice", loop_name="agent:one", prompt="task")
    for expected in (1, 2):
        await internal_runner._assemble_context(engine, lookup, prompt, "task", "agent:one", None, "child", registry_token=None)
        row = store.get(memory_id, user_id="alice")
        assert row is not None and row["hit_count"] == expected
    assert [item["id"] for item in recalled[0]["injected"]] == [memory_id]
    assert [item["id"] for item in recalled[1]["injected"]] == [memory_id]


@pytest.mark.asyncio
@pytest.mark.parametrize("frozen", [False, True], ids=["fresh", "frozen"])
async def test_runner_context_query_reports_assembly_freeze(monkeypatch, frozen):
    from blade_agent.host.prompting.types import AssembledPrompt, AssemblyTrace

    lookup = internal_runner.RunLookup(session_id="s", user_id="alice")
    assembly = AssembledPrompt("system", (), AssemblyTrace((), ()), contexts_frozen=frozen)
    monkeypatch.setattr(internal_runner, "_assemble_context", AsyncMock(return_value=(assembly, None)))
    result = await internal_runner.load_context_atoms(
        lookup, engine=object(), prepared=({"topic_asset_note": None, "message": "task", "branch_tip": None, "start_reason": "user"}, object()),
    )
    assert result == {"atoms": [], "contexts_frozen": frozen}
