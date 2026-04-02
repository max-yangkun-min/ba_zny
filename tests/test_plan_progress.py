"""Tests for plan progress helper functions and trigger logic."""

from pathlib import Path

from blade_agent.core.executor.plan_progress import PlanProgressTracker
from blade_agent.core.executor.tasks import assign_step_ids, validate_plan_yaml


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
