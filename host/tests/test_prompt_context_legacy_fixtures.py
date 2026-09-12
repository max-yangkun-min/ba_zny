from __future__ import annotations

import json
import shutil
import sqlite3
from pathlib import Path
from typing import Any

import pytest

from blade_agent.core.runtime.types import AgentLoopResult
from blade_agent.host.orchestrator import ChatOrchestrator, ChatRequest, PromptBuilder
from blade_agent.host.projections import ProjectionBuilder, TurnKind
from blade_agent.host.sessions import SessionManager
from blade_agent.host.skills.registry import SkillMeta, SkillRegistry
from blade_agent.host.solutions import (
    BuiltinSolutionRef,
    HubSolutionRef,
    SolutionRegistry,
)
from blade_agent.host.tool_host import ToolRegistry


FIXTURE_ROOT = Path(__file__).parent / "fixtures" / "prompt_context_legacy"
# (contribution_name, order, source kind)。拆分后 contribution 名和 source kind
# 不再一一对应：三个 platform-services 原子共用一个 kind，不同的 key。
_EXPECTED_CONTEXTS = (
    ("platform-network-reach", 120, "platform-services"),
    ("date-info", 140, "date-info"),
    ("sandbox-description", 310, "sandbox-description"),
    ("runtime-web-capabilities", 320, "runtime-context"),
    ("runtime-working-directory", 340, "runtime-context"),
    ("agent-instructions-solution", 350, "agent-instructions"),
    ("knowledge-base-notes", 368, "knowledge-base-notes"),
    ("application-runtime", 370, "application-runtime"),
    ("mcp-app-context", 372, "mcp-app-context"),
    ("agent-instructions-home", 510, "agent-instructions"),
    ("agent-instructions-workspace-files", 520, "agent-instructions"),
    ("skill-catalog", 530, "skill-catalog"),
    ("workspace-directory-tree", 540, "workspace-context"),
    ("memory", 560, "memory"),
    ("skill-recommendations", 565, "skill-recommendations"),
    ("user-profile", 1400, "user-profile"),
)


class _StubLLM:
    default_model = "fixture-model"


def _fixture_cases() -> list[dict[str, Any]]:
    manifest = json.loads((FIXTURE_ROOT / "manifest.json").read_text(encoding="utf-8"))
    return list(manifest["cases"])


def _materialize_runtime_layout(root: Path) -> None:
    for case in _fixture_cases():
        session_id = str(case["session_id"])
        session_root = root / session_id
        workspace = session_root / "workspace"
        history_dir = session_root / ".blade" / "history"
        workspace.mkdir(parents=True, exist_ok=True)
        history_dir.mkdir(parents=True, exist_ok=True)
        shutil.copy2(
            root / "histories" / f"{session_id}.jsonl",
            history_dir / "session.jsonl",
        )
        shutil.copy2(
            root / "workspaces" / session_id / "AGENTS.md",
            workspace / "AGENTS.md",
        )
        setup = root / "setups" / f"{session_id}.json"
        if setup.is_file():
            shutil.copy2(setup, session_root / ".blade" / "session-setup.json")
        solution = root / "solutions" / session_id
        if solution.is_dir():
            shutil.copytree(
                solution,
                session_root / ".blade" / "session-solution",
            )


def _load_snapshot_solution(
    manager: SessionManager,
    registry: SolutionRegistry,
    session_id: str,
) -> Any | None:
    info = manager.index.get(session_id)
    assert info is not None
    snapshot = manager.blade_meta_dir(session_id) / "session-solution"
    if snapshot.is_dir():
        assert info.solution_identity is not None
        return registry.load_snapshot(
            info.solution_identity.solution_id,
            snapshot,
            skill_registry=SkillRegistry((), registry_url=""),
            solution_ref=info.solution_ref,
            validate_imported_skills=False,
        )
    if isinstance(info.solution_ref, BuiltinSolutionRef):
        return registry.get(info.solution_ref.name)
    return None


def _assert_migrated_shape(manager: SessionManager, session_id: str, shape: str) -> None:
    info = manager.index.get(session_id)
    assert info is not None
    if shape == "ship-attack-template":
        assert info.template_id == "ship_attack"
        assert info.solution_identity is None
    elif shape == "builtin-solution":
        assert info.solution_ref == BuiltinSolutionRef(name="skill_editor")
    elif shape == "hub-solution":
        assert info.solution_ref == HubSolutionRef(
            org="acme",
            name="expense-review",
        )
    elif shape == "session-snapshot-solution":
        assert info.solution_id == "private-draft"
        assert info.solution_ref is None
    else:
        assert info.solution_ref == BuiltinSolutionRef(name="general_chat")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "case",
    _fixture_cases(),
    ids=lambda case: str(case["shape"]),
)
async def test_legacy_fixture_opens_and_continues_without_rewriting_old_jsonl(
    case: dict[str, Any],
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    copied_root = tmp_path / "legacy-sessions"
    shutil.copytree(FIXTURE_ROOT, copied_root)
    _materialize_runtime_layout(copied_root)
    session_id = str(case["session_id"])
    history_path = copied_root / session_id / ".blade" / "history" / "session.jsonl"
    original_bytes = history_path.read_bytes()
    original_lines = original_bytes.splitlines(keepends=True)
    original_entries = [json.loads(line) for line in original_bytes.splitlines()]
    assert all(entry.get("kind") != "context" for entry in original_entries)

    with sqlite3.connect(copied_root / ".sessions.db") as connection:
        old_columns = {
            str(row[1])
            for row in connection.execute("PRAGMA table_info(sessions)").fetchall()
        }
    assert {
        "id",
        "intent",
        "status",
        "created_at",
        "updated_at",
        "solution_id",
        "biz_role_id",
        "template_id",
        "solution_identity_json",
        "workspace_path",
    } <= old_columns

    registry = SolutionRegistry.scan_builtin()
    manager = SessionManager(copied_root, default_model="fixture-model")
    manager.migrate_solution_identities(registry.ids())
    _assert_migrated_shape(manager, session_id, str(case["shape"]))
    initial_store = manager.history_store(session_id)
    expected_parent = str(case.get("branch_tip") or initial_store.active_branch or "")

    captured: dict[str, Any] = {}

    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        captured.update(kwargs)
        kwargs["on_entry"]({"role": "assistant", "content": "fixture continued"})
        return AgentLoopResult(output="fixture continued", turns_used=1)

    monkeypatch.setattr(
        "blade_agent.host.orchestrator.chat.agent_loop",
        fake_agent_loop,
    )

    async def current_agents_md(target_session_id: str) -> str:
        return (
            manager.user_workspace(target_session_id) / "AGENTS.md"
        ).read_text(encoding="utf-8")

    skill = SkillMeta(
        skill_id="fixture/legacy-skill",
        display_name="旧会话能力",
        description="用于验证旧会话的技能目录",
        md_path="/runtime/skills/fixture/legacy-skill/SKILL.md",
        source_kind="container",
    )
    orchestrator = ChatOrchestrator(
        llm=_StubLLM(),
        session_manager=manager,
        tool_registry=ToolRegistry(),
        prompt_builder=PromptBuilder(),
        skill_registry=SkillRegistry((), registry_url=""),
        solution_registry=registry,
        session_solution_resolver=lambda sid: _load_snapshot_solution(
            manager,
            registry,
            sid,
        ),
        sandbox_agents_md_resolver=current_agents_md,
        builtin_skills=[skill],
        session_skill_root_resolver=manager.sandbox_skill_root,
        session_skill_display_root_resolver=manager.runtime_state_display_path,
    )

    result = await orchestrator.chat(
        ChatRequest(
            session_id=session_id,
            message=case.get("message"),
            branch_tip=case.get("branch_tip"),
        )
    )
    assert result.output == "fixture continued"

    updated_bytes = history_path.read_bytes()
    assert updated_bytes.startswith(original_bytes)
    assert updated_bytes.splitlines(keepends=True)[: len(original_lines)] == original_lines
    appended = [
        json.loads(line)
        for line in updated_bytes.splitlines()[len(original_lines) :]
    ]
    contexts = [entry for entry in appended if entry.get("kind") == "context"]
    # 各 fixture 的 Solution 快照、工作区内容不同，Absent 的原子也不同，
    # 所以只断言"是完整清单的子序列"：名字都认得、顺序不乱、没有多出来的。
    appended_contexts = [
        (
            entry["data"]["contribution_name"],
            entry["data"]["order"],
            entry["source"]["kind"],
        )
        for entry in contexts
    ]
    remaining = list(_EXPECTED_CONTEXTS)
    for item in appended_contexts:
        assert item in remaining, item
        remaining = remaining[remaining.index(item) + 1 :]
    # 与部署环境无关、必然 Present 的几个，每个 fixture 都该有。
    assert {name for name, _order, _kind in appended_contexts} >= {
        "platform-network-reach",
        "date-info",
        "runtime-web-capabilities",
        "runtime-working-directory",
        "skill-catalog",
    }
    assert all(entry["data"]["action"] == "published" for entry in contexts)
    assert all(entry["data"]["reason"] == "initial" for entry in contexts)
    assert contexts[0]["parent_id"] == (expected_parent or None)
    for previous, current in zip(contexts, contexts[1:]):
        assert current["parent_id"] == previous["id"]

    direct_users = [
        entry
        for entry in appended
        if entry.get("kind") == "message"
        and entry.get("message", {}).get("role") == "user"
    ]
    if case.get("message") is None:
        assert direct_users == []
        assert captured["history"][-1].get("_context") is True
    else:
        assert len(direct_users) == 1
        assert direct_users[0]["parent_id"] == contexts[-1]["id"]
        assert captured["history"][-1].get("_context") is not True

    store = manager.history_store(session_id)
    projected = ProjectionBuilder().from_history(
        store,
        branch_tip=store.active_branch,
    )
    context_turns = [turn for turn in projected if turn.kind == TurnKind.CONTEXT]
    assert len(context_turns) == len(contexts)
    assert all(turn.role == "system" for turn in context_turns)
    assert all(turn.blocks == [] for turn in context_turns)
