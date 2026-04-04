"""Tests for plan progress helper functions and trigger logic."""

import os
import subprocess
import sys
from pathlib import Path

import pytest

from blade_agent.core.events import Event
from blade_agent.host.orchestrator.plan_progress import PlanProgressTracker
from blade_agent.host.orchestrator.tasks import (
    assign_step_ids,
    extract_plan_yaml_from_history_entries,
    load_tasks_from_plan_yaml,
    validate_plan_yaml,
)


class TestAssignStepIds:
    def test_assign_step_ids_empty_returns_empty(self):
        steps: list[dict] = []
        assert assign_step_ids(steps) == []

    def test_assign_step_ids_single_layer(self):
        steps = [{"label": "step 1"}, {"label": "step 2"}, {"label": "step 3"}]
        result = assign_step_ids(steps)
        assert [step["id"] for step in result] == ["1", "2", "3"]

    def test_assign_step_ids_nested_steps(self):
        steps = [
            {
                "label": "parent 1",
                "children": [
                    {"label": "child 1.1"},
                    {"label": "child 1.2"},
                ],
            },
            {"label": "parent 2", "children": [{"label": "child 2.1"}]},
        ]

        result = assign_step_ids(steps)
        assert result[0]["id"] == "1"
        assert result[0]["children"][0]["id"] == "1.1"
        assert result[0]["children"][1]["id"] == "1.2"
        assert result[1]["id"] == "2"
        assert result[1]["children"][0]["id"] == "2.1"

    def test_assign_step_ids_idempotent_for_existing_ids(self):
        steps = [
            {
                "id": "1",
                "label": "parent",
                "children": [{"id": "1.1", "label": "child"}],
            },
            {"id": "2", "label": "next"},
        ]
        result = assign_step_ids(steps)
        assert result[0]["id"] == "1"
        assert result[0]["children"][0]["id"] == "1.1"
        assert result[1]["id"] == "2"

    def test_assign_step_ids_skips_non_dict_elements(self):
        steps = [
            "not-a-dict",
            {"label": "step 1"},
            2,
            {
                "label": "parent",
                "children": ["bad-child", {"label": "child"}],
            },
        ]

        result = assign_step_ids(steps)
        assert isinstance(result, list)
        assert "id" not in result[0]
        assert result[1]["id"] == "2"
        assert not isinstance(result[2], dict)  # int element unchanged
        assert result[3]["id"] == "4"
        assert "id" not in result[3]["children"][0]
        assert result[3]["children"][1]["id"] == "4.2"


class TestValidatePlanYamlStatus:
    def test_validate_plan_yaml_legal_status_values(self):
        data = {
            "title": "title",
            "objective": "objective",
            "steps": [
                {"label": "pending step", "status": "pending"},
                {"label": "running step", "status": "running"},
                {"label": "done step", "status": "done"},
                {"label": "failed step", "status": "failed"},
            ],
        }
        assert validate_plan_yaml(data) == []

    def test_validate_plan_yaml_illegal_status_value(self):
        data = {
            "title": "title",
            "objective": "objective",
            "steps": [{"label": "invalid status", "status": "broken"}],
        }
        errors = validate_plan_yaml(data)
        assert any("必须是 pending、running、done、failed 之一" in error for error in errors)

    def test_validate_plan_yaml_missing_status_is_optional(self):
        data = {
            "title": "title",
            "objective": "objective",
            "steps": [{"label": "no status"}],
        }
        assert validate_plan_yaml(data) == []


class TestPlanProgressTrackerShouldTrigger:
    def _make_tracker(self, plan_path: Path) -> PlanProgressTracker:
        return PlanProgressTracker(plan_yaml_path=plan_path, profile=None, event_handler=None, session_id="session-1")  # type: ignore[arg-type]

    def test_should_trigger_priority_tools(self, tmp_path: Path):
        plan_path = tmp_path / "PLAN.yaml"
        plan_path.write_text("title: x\nobjective: y\nsteps: []", encoding="utf-8")
        tracker = self._make_tracker(plan_path)

        assert tracker.should_trigger("RunSkillTool") is True
        assert tracker.should_trigger("Agent") is True
        assert tracker.should_trigger("Write") is True

    def test_should_trigger_read_tool_every_three(self, tmp_path: Path):
        plan_path = tmp_path / "PLAN.yaml"
        plan_path.write_text("title: x\nobjective: y\nsteps: []", encoding="utf-8")
        tracker = self._make_tracker(plan_path)

        assert tracker.should_trigger("Read") is False
        assert tracker.should_trigger("Read") is False
        assert tracker.should_trigger("Read") is True

    def test_should_trigger_returns_false_when_plan_file_missing(self, tmp_path: Path):
        tracker = self._make_tracker(tmp_path / "PLAN.yaml")
        assert tracker.should_trigger("RunSkillTool") is False

    def test_should_trigger_resets_counter_after_trigger(self, tmp_path: Path):
        plan_path = tmp_path / "PLAN.yaml"
        plan_path.write_text("title: x\nobjective: y\nsteps: []", encoding="utf-8")
        tracker = self._make_tracker(plan_path)

        assert tracker.should_trigger("Read") is False
        assert tracker.should_trigger("Read") is False
        assert tracker.should_trigger("Read") is True
        assert tracker.should_trigger("Read") is False
        assert tracker.should_trigger("Read") is False
        assert tracker.should_trigger("Read") is True


def test_plan_progress_module_imports_from_host_package() -> None:
    repo_root = Path(__file__).resolve().parents[1]
    env = os.environ.copy()
    env["PYTHONPATH"] = os.pathsep.join(
        [
            str(repo_root / "core" / "src"),
            str(repo_root / "host" / "src"),
        ]
    )

    result = subprocess.run(
        [sys.executable, "-c", "import blade_agent.host.orchestrator.plan_progress"],
        cwd=repo_root,
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )

    assert result.returncode == 0, result.stderr or result.stdout


def test_load_tasks_from_plan_yaml_maps_running_to_in_progress() -> None:
    tasks = load_tasks_from_plan_yaml(
        "title: demo\nobjective: ship it\nsteps:\n  - label: first step\n    status: running\n"
    )

    assert tasks == [
        {
            "id": "1",
            "goal": "first step",
            "skills": [],
            "depends_on": [],
            "status": "in_progress",
            "result_summary": "",
            "number": "1",
        }
    ]


def test_extract_plan_yaml_from_history_entries_prefers_plan_status_snapshot() -> None:
    plan_yaml = extract_plan_yaml_from_history_entries(
        [
            {
                "kind": "message",
                "message": {
                    "role": "assistant",
                    "tool_calls": [
                        {
                            "id": "call-1",
                            "function": {
                                "name": "Write",
                                "arguments": '{"file_path":"PLAN.yaml","content":"title: old"}',
                            },
                        }
                    ],
                },
            },
            {
                "kind": "message",
                "message": {"role": "tool", "tool_call_id": "call-1", "content": "ok"},
            },
            {
                "kind": "plan_status",
                "data": {"plan_yaml": "title: new", "statuses": {"1": "done"}},
            },
        ]
    )

    assert plan_yaml == "title: new"


class _CollectingHandler:
    def __init__(self) -> None:
        self.events: list[Event] = []

    def on_event(self, event: Event) -> None:
        self.events.append(event)


class _RecordingHistoryStore:
    def __init__(self) -> None:
        self.entries: list[dict] = []

    def append(self, entry: dict, *, branch_tip: str | None = None) -> str:
        del branch_tip
        self.entries.append(entry)
        return str(len(self.entries))


@pytest.mark.asyncio
async def test_plan_progress_tracker_persists_plan_status_and_emits_task_updates(
    tmp_path: Path,
) -> None:
    plan_path = tmp_path / "PLAN.yaml"
    plan_path.write_text(
        "title: demo\nobjective: ship it\nsteps:\n  - id: '1'\n    label: first step\n",
        encoding="utf-8",
    )
    handler = _CollectingHandler()
    history = _RecordingHistoryStore()
    tracker = PlanProgressTracker(
        plan_yaml_path=plan_path,
        profile=None,
        event_handler=handler,  # type: ignore[arg-type]
        session_id="session-1",
        history_store=history,
    )

    async def _fake_call_llm(user_content: str) -> dict[str, object]:
        del user_content
        return {"updates": [{"id": "1", "status": "running"}]}

    tracker._call_llm = _fake_call_llm  # type: ignore[method-assign]

    await tracker.update_status("Write", {"file_path": "PLAN.yaml"}, "ok")

    assert len(history.entries) == 1
    assert history.entries[0]["kind"] == "plan_status"
    assert history.entries[0]["loop_name"] == "root"
    assert history.entries[0]["data"]["statuses"] == {"1": "running"}
    assert history.entries[0]["data"]["plan_yaml"] == (
        "title: demo\n"
        "objective: ship it\n"
        "steps:\n"
        "- id: '1'\n"
        "  label: first step\n"
        "  status: running\n"
    )
    assert [event.type for event in handler.events] == ["plan:status:update", "task:updated"]
    assert handler.events[1].payload["tasks"] == [
        {
            "id": "1",
            "goal": "first step",
            "skills": [],
            "depends_on": [],
            "status": "in_progress",
            "result_summary": "",
            "number": "1",
        }
    ]
