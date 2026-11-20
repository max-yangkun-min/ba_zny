from __future__ import annotations

from datetime import date, datetime
import hashlib
from pathlib import Path
from typing import Any

import pytest

from tests._helpers.history import bind_offline_history
from tests._helpers.replay import (
    go_replay_baseline_binary as go_replay_baseline_binary,
    make_context_engine,
    run_go_context_turn,
)

from blade_agent.core.runtime.types import ToolSpec
from blade_agent.host.llm.compat import DEFAULT_COMPAT
from blade_agent.host.llm.messages import prepare_messages_for_request
from blade_agent.host.instructions.reader import LocalInstructionFileSystem
from blade_agent.host.instructions.types import InstructionDiscoveryConfig
from blade_agent.host.network_env import NetworkEnv
from blade_agent.host.orchestrator import PromptBuilder
from blade_agent.host.prompting.context_projector import (
    canonical_json,
    context_revision,
    latest_visible_context_entries,
)
from blade_agent.host.prompting.registry import PromptRegistry
from blade_agent.host.prompting.types import (
    Absent,
    AssembledContext,
    AssemblyTrace,
    ContextSource,
    ContextValue,
    Present,
    AssembledPrompt,
    Unavailable,
)
from blade_agent.host.sessions import (
    JsonlHistoryStore,
    MODES,
    ModeId,
    SessionManager,
)
from blade_agent.host.skills.registry import SkillMeta


def _value(content: str) -> ContextValue:
    return ContextValue(
        content=content,
        source=ContextSource(
            kind="test-context",
            form="snapshot",
            key="test-baseline",
            data={"fixture": True},
        ),
        display={"title": "测试上下文"},
    )


def _expected(result: Present | Absent | Unavailable) -> tuple[AssembledContext, ...]:
    return (AssembledContext(name="test-context", order=100, result=result),)


def _append_projection(
    store: JsonlHistoryStore,
    entries: tuple[dict[str, Any], ...],
    branch_tip: str | None,
) -> str | None:
    tip = branch_tip
    for entry in entries:
        tip = store.append(entry, branch_tip=tip)
    return tip


def _assembly(*items: AssembledContext) -> AssembledPrompt:
    return AssembledPrompt(
        system_prompt="system",
        contexts=tuple(items),
        trace=AssemblyTrace(system_sections=(), contexts=()),
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("contributor", "source_kind"),
    [
        ("agent-instructions-workspace-files", "agent-instructions"),
        ("skill-catalog", "skill-catalog"),
        ("runtime-working-directory", "runtime-context"),
    ],
    ids=["instructions-hook", "skills-hook", "cwd-hook"],
)
async def test_real_prompt_contributor_reports_source_changes(
    tmp_path: Path,
    contributor: str,
    source_kind: str,
) -> None:
    """The lifecycle matrix must exercise the real PromptBuilder contributors."""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    instructions = workspace / "AGENTS.md"
    instructions.write_text("instructions-v1", encoding="utf-8")
    skill_path = "/skills/alpha/SKILL.md"
    state: dict[str, Any] = {
        "skills": [
            SkillMeta(
                skill_id="alpha",
                description="alpha description",
                md_path=skill_path,
                source_kind="container",
            )
        ],
        "cwd": str(workspace),
        "tree": ".\n└── first.txt",
        "tools": (),
    }
    prompt_builder = PromptBuilder(network_env_getter=lambda: NetworkEnv.OFFLINE)

    def instruction_config() -> InstructionDiscoveryConfig:
        fs = LocalInstructionFileSystem()
        return InstructionDiscoveryConfig(
            host_file_system=fs,
            workspace_file_system=fs,
            workspace_root=workspace,
            workspace_cwd=workspace,
            workspace_visible_root="/workspace",
        )

    async def assemble(_load_context=None) -> AssembledPrompt:
        result = prompt_builder.build_prompt(
            mode=MODES[ModeId.EXECUTING],
            session_id="real-contributor",
            base_prompt="base",
            today=date(2026, 8, 21),
            cwd=state["cwd"],
            user_workspace=workspace,
            tools=state["tools"],
            skills=state["skills"],
            instruction_config=instruction_config(),
        )
        assert result.assemble_context is not None
        return await prompt_builder.assemble(result.assemble_context)

    def context_for(assembly: AssembledPrompt) -> AssembledContext:
        return next(item for item in assembly.contexts if item.name == contributor)

    first_assembly = await assemble()
    first_context = context_for(first_assembly)
    assert isinstance(first_context.result, Present)
    assert first_context.result.value.source.kind == source_kind
    if contributor == "agent-instructions-workspace-files":
        assert "instructions-v1" in first_context.result.value.content
    elif contributor == "skill-catalog":
        assert "alpha" in first_context.result.value.content
    else:
        assert str(workspace) in first_context.result.value.content
    if contributor == "agent-instructions-workspace-files":
        instructions.write_text("instructions-v2", encoding="utf-8")
    elif contributor == "skill-catalog":
        state["skills"] = [
            SkillMeta(
                skill_id="alpha",
                description="alpha description",
                md_path="/skills/resynced/SKILL.md",
                source_kind="container",
            )
        ]
    else:
        state["cwd"] = str(tmp_path / "changed-workspace")
        state["tools"] = (
            ToolSpec(
                name="search:WebSearch",
                display_name="搜索",
                description="搜索资料",
                parameters={},
            ),
        )

    changed_assembly = await assemble()
    changed_context = context_for(changed_assembly)
    assert isinstance(changed_context.result, Present)
    assert changed_context.result.value != first_context.result.value

    if contributor == "agent-instructions-workspace-files":
        instructions.unlink()
    elif contributor == "skill-catalog":
        state["skills"] = []
    else:
        return

    removed_context = context_for(await assemble())
    assert isinstance(removed_context.result, Absent)


def test_revision_is_stable_canonical_json_with_unescaped_chinese() -> None:
    source = ContextSource(
        kind="测试",
        form="snapshot",
        key="基线",
        data={"ignored": "不参与 revision"},
    )
    canonical = canonical_json(
        {
            "source": {
                "version": 1,
                "key": "基线",
                "kind": "测试",
                "form": "snapshot",
            },
            "content": {"乙": 2, "甲": 1},
        }
    )
    expected = "sha256:" + hashlib.sha256(canonical.encode("utf-8")).hexdigest()

    assert "测试" in canonical
    assert "\\u6d4b" not in canonical
    assert context_revision(source, {"甲": 1, "乙": 2}) == expected


def test_context_internal_marker_is_not_sent_to_provider() -> None:
    prepared = prepare_messages_for_request(
        [{"role": "user", "content": "context", "_context": True}],
        DEFAULT_COMPAT,
    )

    assert prepared == [{"role": "user", "content": "context"}]


@pytest.mark.process
@pytest.mark.asyncio
async def test_chat_orchestrator_opens_contexts_before_user_on_real_jsonl_chain(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, go_replay_baseline_binary: Path,
) -> None:
    from dataclasses import asdict

    registry = PromptRegistry()
    system_render_count = 0

    def render_system(_context: Any) -> str:
        nonlocal system_render_count
        system_render_count += 1
        return "system"

    async def render_context(_context: Any) -> Present:
        return Present(_value("chat baseline"))

    registry.section(name="test-system", order=100, render=render_system)
    registry.context(name="test-context", order=100, render=render_context)
    prompt_builder = PromptBuilder(registry=registry.freeze())
    assembled = []
    actual_assemble = prompt_builder.assemble_contexts

    async def capture_assembly(*args, **kwargs):
        result = await actual_assemble(*args, **kwargs)
        assembled.append(result)
        return result

    monkeypatch.setattr(prompt_builder, "assemble_contexts", capture_assembly)
    manager = SessionManager(tmp_path / "workspace", default_model="test-model")
    bind_offline_history(manager)
    manager.create_session("session-atomic", "intent", user_id="user-1")
    engine = make_context_engine(tmp_path, manager, prompt_builder=prompt_builder)
    result = await run_go_context_turn(engine, go_replay_baseline_binary, "session-atomic", "hello", "done", monkeypatch)
    chain = manager.history_store("session-atomic").entries()
    assert system_render_count == 2
    assert [entry["kind"] for entry in chain] == ["context", "message", "message"]
    assert chain[1]["parent_id"] == chain[0]["id"]
    assert chain[2]["parent_id"] == chain[1]["id"]
    assert chain[2]["message"]["content"] == "done"
    input_time = datetime.fromisoformat(chain[1]["timestamp"]).replace(microsecond=0).isoformat()
    assert [message["content"] for message in result["messages"]] == [
        "system", chain[0]["message"]["content"] + f"\n\n[{input_time}]\nhello",
    ]
    assert len(assembled) == 1
    trace = asdict(assembled[0].trace)
    assert trace["system_sections"] == ({"name": "test-system", "order": 100, "status": "included", "chars": len("system")},)
    assert trace["contexts"] == ({
        "name": "test-context", "order": 100, "status": "present", "chars": len("chat baseline"),
        "source_kind": "test-context", "source_form": "snapshot", "source_key": "test-baseline",
        "error_code": None, "injection_policy": "refresh",
    },)
    assert chain[0]["data"]["action"] == "published"
    assert chain[0]["data"]["reason"] == "initial"
    assert chain[0]["data"]["contribution_name"] == "test-context"
    assert chain[0]["data"]["order"] == 100


def test_latest_visible_context_entries_drops_superseded_identity() -> None:
    selected = {
        "id": "ctx-selected",
        "kind": "context",
        "source": {"kind": "plugin-references", "key": "selection:3"},
        "data": {"contribution_name": "plugin-references"},
    }
    cleared = {
        "id": "ctx-cleared",
        "kind": "context",
        "source": {"kind": "plugin-references", "key": "selection:none"},
        "data": {
            "contribution_name": "plugin-references",
            "supersedes_entry_id": "ctx-selected",
        },
    }
    selected_again = {
        "id": "ctx-selected-again",
        "kind": "context",
        "source": {"kind": "plugin-references", "key": "selection:3"},
        "data": {
            "contribution_name": "plugin-references",
            "supersedes_entry_id": "ctx-cleared",
        },
    }

    latest = latest_visible_context_entries([selected, cleared, selected_again])

    assert latest == {("plugin-references", "selection:3"): selected_again}
