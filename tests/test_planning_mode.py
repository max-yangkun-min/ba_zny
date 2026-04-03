"""Tests for planning mode: entry types, context filtering, restricted write."""

import json

import pytest

from blade_agent.core.entries import (
    EntryKind,
    MessageEntry,
    PlanningEnterEntry,
    PlanningExitEntry,
    PlanningSummaryEntry,
    RewindMarkerEntry,
    SessionHeaderEntry,
    _now,
)
from blade_agent.core.sandbox import LocalSandboxProvider, Sandbox
from blade_agent.core.session import ConversationLog


# ---------------------------------------------------------------------------
# Entry model serialization
# ---------------------------------------------------------------------------


class TestEntryModels:
    def test_message_entry_roundtrip(self):
        entry = MessageEntry(
            id="abc1",
            parent_id=None,
            timestamp=_now(),
            message={"role": "user", "content": "hello"},
        )
        raw = json.loads(entry.model_dump_json())
        assert raw["kind"] == "message"
        assert raw["message"]["role"] == "user"

    def test_planning_enter_roundtrip(self):
        entry = PlanningEnterEntry(id="abc2", parent_id="abc1", timestamp=_now())
        raw = json.loads(entry.model_dump_json())
        assert raw["kind"] == "planning_enter"
        assert raw["parent_id"] == "abc1"

    def test_rewind_marker_no_id(self):
        entry = RewindMarkerEntry(timestamp=_now(), target_id="abc1")
        raw = json.loads(entry.model_dump_json())
        assert raw["kind"] == "rewind_marker"
        assert "id" not in raw or raw.get("id") is None

    def test_session_header(self):
        entry = SessionHeaderEntry(
            timestamp=_now(),
            model="test-model",
            intent="test",
        )
        raw = json.loads(entry.model_dump_json())
        assert raw["kind"] == "session_header"


# ---------------------------------------------------------------------------
# ConversationLog: build_llm_context with planning phases
# ---------------------------------------------------------------------------


def _make_log_with_planning(tmp_path):
    """Create a log with: msg1 → planning_enter → msg2 → msg3 → planning_exit → planning_summary → msg4."""
    session_dir = tmp_path / "test-session"
    log = ConversationLog(session_dir)
    log.create("test", "model", "intent")

    log.append_message({"role": "user", "content": "before planning"})
    log.append_entry(PlanningEnterEntry(id="", parent_id=None, timestamp=_now()))
    log.append_message({"role": "user", "content": "planning q1"})
    log.append_message({"role": "assistant", "content": "planning a1"})
    log.append_entry(
        PlanningExitEntry(
            id="", parent_id=None, timestamp=_now(), data={"task_count": 1}
        )
    )
    log.append_entry(
        PlanningSummaryEntry(
            id="",
            parent_id=None,
            timestamp=_now(),
            message={
                "role": "user",
                "content": "<planning-summary>\n## Plan\nStep 1\n</planning-summary>",
            },
        )
    )
    log.append_message({"role": "user", "content": "after planning"})
    return log


class TestBuildLlmContext:
    def test_compressed_planning_phase_skipped(self, tmp_path):
        """Messages inside a compressed planning phase are excluded from LLM context."""
        log = _make_log_with_planning(tmp_path)
        ctx = log.build_llm_context()

        contents = [m["content"] for m in ctx]
        assert "before planning" in contents
        assert "after planning" in contents
        # Planning summary should be included
        assert any("<planning-summary>" in c for c in contents)
        # Original planning messages should NOT be included
        assert "planning q1" not in contents
        assert "planning a1" not in contents

    def test_uncompressed_planning_phase_included(self, tmp_path):
        """If no summary exists, planning phase messages are included normally."""
        session_dir = tmp_path / "test-session"
        log = ConversationLog(session_dir)
        log.create("test", "model", "intent")

        log.append_message({"role": "user", "content": "before"})
        log.append_entry(PlanningEnterEntry(id="", parent_id=None, timestamp=_now()))
        log.append_message({"role": "user", "content": "in planning"})
        # No exit/summary — still in planning
        ctx = log.build_llm_context()
        contents = [m["content"] for m in ctx]
        assert "before" in contents
        assert "in planning" in contents

    def test_multiple_planning_phases(self, tmp_path):
        """Multiple planning phases are each handled independently."""
        session_dir = tmp_path / "test-session"
        log = ConversationLog(session_dir)
        log.create("test", "model", "intent")

        # Phase 1 (compressed)
        log.append_entry(PlanningEnterEntry(id="", parent_id=None, timestamp=_now()))
        log.append_message({"role": "user", "content": "phase1 msg"})
        log.append_entry(PlanningExitEntry(id="", parent_id=None, timestamp=_now()))
        log.append_entry(
            PlanningSummaryEntry(
                id="",
                parent_id=None,
                timestamp=_now(),
                message={"role": "user", "content": "summary1"},
            )
        )

        log.append_message({"role": "user", "content": "between phases"})

        # Phase 2 (compressed)
        log.append_entry(PlanningEnterEntry(id="", parent_id=None, timestamp=_now()))
        log.append_message({"role": "user", "content": "phase2 msg"})
        log.append_entry(PlanningExitEntry(id="", parent_id=None, timestamp=_now()))
        log.append_entry(
            PlanningSummaryEntry(
                id="",
                parent_id=None,
                timestamp=_now(),
                message={"role": "user", "content": "summary2"},
            )
        )

        ctx = log.build_llm_context()
        contents = [m["content"] for m in ctx]

        assert "phase1 msg" not in contents
        assert "phase2 msg" not in contents
        assert "summary1" in contents
        assert "summary2" in contents
        assert "between phases" in contents

    def test_build_context_alias(self, tmp_path):
        """build_context() is an alias for build_llm_context()."""
        log = _make_log_with_planning(tmp_path)
        assert log.build_context() == log.build_llm_context()


# ---------------------------------------------------------------------------
# ConversationLog: build_ui_context
# ---------------------------------------------------------------------------


class TestBuildUiContext:
    def test_includes_planning_markers(self, tmp_path):
        log = _make_log_with_planning(tmp_path)
        ui = log.build_ui_context()

        kinds = [e["kind"] for e in ui]
        assert EntryKind.PLANNING_ENTER in kinds
        assert EntryKind.PLANNING_EXIT in kinds
        assert EntryKind.PLANNING_SUMMARY in kinds
        assert EntryKind.MESSAGE in kinds

    def test_all_messages_visible_in_ui(self, tmp_path):
        """UI context includes all messages, even those in compressed planning phases."""
        log = _make_log_with_planning(tmp_path)
        ui = log.build_ui_context()

        # All messages should be visible in UI
        message_contents = [
            e.get("content", "") for e in ui if e["kind"] == EntryKind.MESSAGE
        ]
        assert "before planning" in message_contents
        assert "planning q1" in message_contents
        assert "after planning" in message_contents

    def test_subagent_ui_context_does_not_recurse_root_subagent_index(self, tmp_path):
        session_dir = tmp_path / "test-session"
        log = ConversationLog(session_dir)
        log.create("test", "model", "intent")
        log.append_message({"role": "user", "content": "root user"})

        child = log.create_subagent("fork-agent-1", "agent")
        child.append_message({"role": "assistant", "content": "subagent reply"})

        reloaded = ConversationLog(session_dir)
        assert reloaded.load() is True

        child_log = reloaded.load_subagent("fork-agent-1")
        assert child_log is not None
        assert child_log.list_subagents() == []

        ui = reloaded.build_ui_context(include_sub_loops=True)
        contents = [
            entry.get("content", "")
            for entry in ui
            if entry["kind"] == EntryKind.MESSAGE
        ]
        assert contents == ["root user", "subagent reply"]


# ---------------------------------------------------------------------------
# ConversationLog: persistence and reload
# ---------------------------------------------------------------------------


class TestPersistence:
    def test_planning_entries_survive_reload(self, tmp_path):
        log = _make_log_with_planning(tmp_path)
        original_ctx = log.build_llm_context()

        # Reload from disk
        log2 = ConversationLog(log.session_dir)
        log2.load()
        reloaded_ctx = log2.build_llm_context()

        assert len(original_ctx) == len(reloaded_ctx)
        for orig, reloaded in zip(original_ctx, reloaded_ctx):
            assert orig["content"] == reloaded["content"]

    def test_rewind_works_with_planning_entries(self, tmp_path):
        """Rewind across planning boundaries works correctly."""
        session_dir = tmp_path / "test-session"
        log = ConversationLog(session_dir)
        log.create("test", "model", "intent")

        log.append_message({"role": "user", "content": "q1"})
        log.append_message({"role": "assistant", "content": "a1"})
        log.append_entry(PlanningEnterEntry(id="", parent_id=None, timestamp=_now()))
        log.append_message({"role": "user", "content": "plan q"})
        log.append_entry(PlanningExitEntry(id="", parent_id=None, timestamp=_now()))
        log.append_message({"role": "user", "content": "q2"})

        checkpoints = log.list_user_checkpoints()["nodes"]
        # Should have q1, plan q, q2
        assert len(checkpoints) == 3

        # Rewind to q2
        log.rewind_to(checkpoints[2]["id"])
        ctx = log.build_llm_context()
        contents = [m["content"] for m in ctx]
        assert "q2" not in contents
        assert "q1" in contents


# ---------------------------------------------------------------------------
# Restricted Write (planning mode)
# ---------------------------------------------------------------------------


class TestRestrictedWrite:
    @pytest.mark.asyncio
    async def test_allowed_files(self):
        from blade_agent.core.executor.tools import PLANNING_WRITE_ALLOWLIST

        assert "PLAN.yaml" in PLANNING_WRITE_ALLOWLIST
        assert "findings.md" not in PLANNING_WRITE_ALLOWLIST

    @pytest.mark.asyncio
    async def test_restricted_write_blocks_other_files(self, tmp_path):
        """The restricted write wrapper blocks files not in the allowlist."""
        from blade_agent.core.executor.tools import make_planning_tools
        from blade_agent.core.skill_registry import SkillRegistry

        skills_dir = tmp_path / "skills"
        skills_dir.mkdir()
        sandbox_root = tmp_path / "sandbox"
        sandbox = Sandbox(LocalSandboxProvider(sandbox_root))

        registry = SkillRegistry(skills_dir)
        _, impls = make_planning_tools(registry, skills_dir, sandbox)

        # Try to write a disallowed file
        result = await impls["Write"]({"file_path": "code.py", "content": "bad"}, [])
        assert "错误" in result
        assert "规划模式" in result

    @pytest.mark.asyncio
    async def test_restricted_write_allows_plan(self, tmp_path):
        """The restricted write wrapper allows valid PLAN.yaml."""
        from blade_agent.core.executor.tools import make_planning_tools
        from blade_agent.core.skill_registry import SkillRegistry

        skills_dir = tmp_path / "skills"
        skills_dir.mkdir()
        sandbox_root = tmp_path / "sandbox"
        sandbox = Sandbox(LocalSandboxProvider(sandbox_root))

        registry = SkillRegistry(skills_dir)
        _, impls = make_planning_tools(registry, skills_dir, sandbox)

        result = await impls["Write"](
            {
                "file_path": "PLAN.yaml",
                "content": """\
title: Valid plan
objective: Verify write success
steps:
  - label: Step 1
""",
            },
            [],
        )
        assert "错误" not in result
        assert "共识别 1 个步骤" in result
        assert "title: Valid plan" in (sandbox_root / "PLAN.yaml").read_text()

    @pytest.mark.asyncio
    async def test_restricted_write_blocks_path_escape(self, tmp_path):
        """Writing PLAN.yaml outside sandbox is blocked even though basename matches."""
        from blade_agent.core.executor.tools import make_planning_tools
        from blade_agent.core.skill_registry import SkillRegistry

        skills_dir = tmp_path / "skills"
        skills_dir.mkdir()
        sandbox_root = tmp_path / "sandbox"
        sandbox = Sandbox(LocalSandboxProvider(sandbox_root))
        # Create a PLAN.yaml outside sandbox
        outside = tmp_path / "other"
        outside.mkdir()
        (outside / "PLAN.yaml").write_text("original")

        registry = SkillRegistry(skills_dir)
        _, impls = make_planning_tools(registry, skills_dir, sandbox)

        result = await impls["Write"](
            {"file_path": str(outside / "PLAN.yaml"), "content": "overwritten"}, []
        )
        assert "错误" in result
        assert "沙箱外" in result
        # Original file should be untouched
        assert (outside / "PLAN.yaml").read_text() == "original"

    @pytest.mark.asyncio
    async def test_restricted_write_rejects_invalid_yaml_without_mutating_file(
        self, tmp_path
    ):
        from blade_agent.core.executor.tools import make_planning_tools
        from blade_agent.core.skill_registry import SkillRegistry

        skills_dir = tmp_path / "skills"
        skills_dir.mkdir()
        sandbox_root = tmp_path / "sandbox"
        sandbox = Sandbox(LocalSandboxProvider(sandbox_root))
        target = sandbox_root / "PLAN.yaml"
        target.write_text(
            """\
title: Original
objective: Keep file intact
steps:
  - label: Existing step
"""
        )

        registry = SkillRegistry(skills_dir)
        _, impls = make_planning_tools(registry, skills_dir, sandbox)

        result = await impls["Write"](
            {
                "file_path": "PLAN.yaml",
                "content": """\
title: Broken plan
objective: Missing non-leaf skill
steps:
  - label: Parent
    children:
      - label: Child
""",
            },
            [],
        )

        assert "错误" in result
        assert "拒绝写入" in result
        assert "skill" in result
        assert "Original" in target.read_text()

    @pytest.mark.asyncio
    async def test_restricted_write_rejects_yaml_syntax_error(self, tmp_path):
        from blade_agent.core.executor.tools import make_planning_tools
        from blade_agent.core.skill_registry import SkillRegistry

        skills_dir = tmp_path / "skills"
        skills_dir.mkdir()
        sandbox_root = tmp_path / "sandbox"
        sandbox = Sandbox(LocalSandboxProvider(sandbox_root))

        registry = SkillRegistry(skills_dir)
        _, impls = make_planning_tools(registry, skills_dir, sandbox)

        result = await impls["Write"](
            {"file_path": "PLAN.yaml", "content": "title: broken: yaml"},
            [],
        )

        assert "错误" in result
        assert "YAML 语法不合法" in result
        assert not (sandbox_root / "PLAN.yaml").exists()


# ---------------------------------------------------------------------------
# ConversationLog: infer_mode
# ---------------------------------------------------------------------------


class TestInferMode:
    def test_infer_executing_by_default(self, tmp_path):
        session_dir = tmp_path / "test-session"
        log = ConversationLog(session_dir)
        log.create("test", "model", "intent")
        log.append_message({"role": "user", "content": "hello"})
        assert log.infer_mode() == "executing"

    def test_infer_planning_after_enter(self, tmp_path):
        session_dir = tmp_path / "test-session"
        log = ConversationLog(session_dir)
        log.create("test", "model", "intent")
        log.append_message({"role": "user", "content": "hello"})
        log.append_entry(PlanningEnterEntry(id="", parent_id=None, timestamp=_now()))
        assert log.infer_mode() == "planning"

    def test_infer_executing_after_exit(self, tmp_path):
        session_dir = tmp_path / "test-session"
        log = ConversationLog(session_dir)
        log.create("test", "model", "intent")
        log.append_entry(PlanningEnterEntry(id="", parent_id=None, timestamp=_now()))
        log.append_entry(PlanningExitEntry(id="", parent_id=None, timestamp=_now()))
        assert log.infer_mode() == "executing"

    def test_infer_mode_survives_reload(self, tmp_path):
        session_dir = tmp_path / "test-session"
        log = ConversationLog(session_dir)
        log.create("test", "model", "intent")
        log.append_entry(PlanningEnterEntry(id="", parent_id=None, timestamp=_now()))

        # Reload from disk
        log2 = ConversationLog(session_dir)
        log2.load()
        assert log2.infer_mode() == "planning"


# ---------------------------------------------------------------------------
# ExitPlanMode tool
# ---------------------------------------------------------------------------


class TestExitPlanMode:
    @pytest.mark.asyncio
    async def test_exit_plan_mode_tool_exists(self, tmp_path):
        """ExitPlanMode tool is included in planning mode tools."""
        from blade_agent.core.executor.tools import make_planning_tools
        from blade_agent.core.skill_registry import SkillRegistry

        skills_dir = tmp_path / "skills"
        skills_dir.mkdir()
        sandbox_root = tmp_path / "sandbox"
        sandbox = Sandbox(LocalSandboxProvider(sandbox_root))

        registry = SkillRegistry(skills_dir)
        defs, impls = make_planning_tools(registry, skills_dir, sandbox)

        tool_names = [d.name for d in defs]
        assert "ExitPlanMode" in tool_names
        assert "ExitPlanMode" in impls

    @pytest.mark.asyncio
    async def test_exit_plan_mode_returns_plan(self, tmp_path):
        """ExitPlanMode returns PLAN.yaml content."""
        from blade_agent.core.executor.tools import make_planning_tools
        from blade_agent.core.skill_registry import SkillRegistry

        skills_dir = tmp_path / "skills"
        skills_dir.mkdir()
        sandbox_root = tmp_path / "sandbox"
        sandbox = Sandbox(LocalSandboxProvider(sandbox_root))
        (sandbox_root / "PLAN.yaml").write_text(
            """\
title: Exit plan
objective: Return plan content
steps:
  - label: Step 1
  - label: Step 2
"""
        )

        registry = SkillRegistry(skills_dir)
        _, impls = make_planning_tools(registry, skills_dir, sandbox)

        result = await impls["ExitPlanMode"]({}, [])
        data = json.loads(result)
        assert data["status"] == "awaiting_confirmation"
        assert "Step 1" in data["plan"]
        assert "plans" not in data

    @pytest.mark.asyncio
    async def test_exit_plan_mode_no_plan(self, tmp_path):
        """ExitPlanMode handles missing PLAN.yaml gracefully."""
        from blade_agent.core.executor.tools import make_planning_tools
        from blade_agent.core.skill_registry import SkillRegistry

        skills_dir = tmp_path / "skills"
        skills_dir.mkdir()
        sandbox_root = tmp_path / "sandbox"
        sandbox = Sandbox(LocalSandboxProvider(sandbox_root))

        registry = SkillRegistry(skills_dir)
        _, impls = make_planning_tools(registry, skills_dir, sandbox)

        result = await impls["ExitPlanMode"]({}, [])
        data = json.loads(result)
        assert data["status"] == "awaiting_confirmation"
        assert "未找到" in data["plan"]
        assert "plans" not in data


# ---------------------------------------------------------------------------
# Planning mode constraint injection
# ---------------------------------------------------------------------------


class TestPlanningModeConstraint:
    def test_constraint_text_exists(self):
        from blade_agent.core.executor.tools import PLANNING_MODE_CONSTRAINT

        assert "规划模式已激活" in PLANNING_MODE_CONSTRAINT
        assert "ExitPlanMode" in PLANNING_MODE_CONSTRAINT
        assert "PLAN.yaml" in PLANNING_MODE_CONSTRAINT
