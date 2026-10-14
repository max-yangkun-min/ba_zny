"""Tests for plan progress helper functions and tracker behavior."""

import json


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


def test_extract_plan_yaml_from_history_entries_replays_replace_mode_edit_path() -> None:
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
                                "arguments": json.dumps(
                                    {
                                        "file_path": "PLAN.yaml",
                                        "content": "title: demo\nobjective: old\nsteps: []\n",
                                    }
                                ),
                            },
                        },
                        {
                            "id": "call-2",
                            "function": {
                                "name": "Edit",
                                "arguments": json.dumps(
                                    {
                                        "path": "PLAN.yaml",
                                        "edits": [
                                            {"old_text": "objective: old", "new_text": "objective: new"}
                                        ],
                                    }
                                ),
                            },
                        },
                    ],
                },
            },
            {
                "kind": "message",
                "message": {"role": "tool", "tool_call_id": "call-1", "content": "ok"},
            },
            {
                "kind": "message",
                "message": {"role": "tool", "tool_call_id": "call-2", "content": "ok"},
            },
        ]
    )

    assert plan_yaml == "title: demo\nobjective: new\nsteps: []\n"


def test_extract_plan_yaml_from_history_entries_replays_fuzzy_replace_mode_edit() -> None:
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
                                "arguments": json.dumps(
                                    {
                                        "file_path": "PLAN.yaml",
                                        "content": "title: demo\nobjective: ship it\nsteps:\n    - label: old\n",
                                    }
                                ),
                            },
                        },
                        {
                            "id": "call-2",
                            "function": {
                                "name": "Edit",
                                "arguments": json.dumps(
                                    {
                                        "path": "PLAN.yaml",
                                        "edits": [
                                            {
                                                "old_text": "steps:\n  - label: old",
                                                "new_text": "steps:\n    - label: new",
                                            }
                                        ],
                                    }
                                ),
                            },
                        },
                    ],
                },
            },
            {
                "kind": "message",
                "message": {"role": "tool", "tool_call_id": "call-1", "content": "ok"},
            },
            {
                "kind": "message",
                "message": {"role": "tool", "tool_call_id": "call-2", "content": "ok"},
            },
        ]
    )

    assert plan_yaml == "title: demo\nobjective: ship it\nsteps:\n    - label: new\n"


def test_extract_plan_yaml_from_history_entries_replays_legacy_edit_file_path() -> None:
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
                                "arguments": json.dumps(
                                    {
                                        "file_path": "PLAN.yaml",
                                        "content": "title: demo\nobjective: old\nsteps: []\n",
                                    }
                                ),
                            },
                        },
                        {
                            "id": "call-2",
                            "function": {
                                "name": "Edit",
                                "arguments": json.dumps(
                                    {
                                        "file_path": "PLAN.yaml",
                                        "old_string": "objective: old",
                                        "new_string": "objective: new",
                                    }
                                ),
                            },
                        },
                    ],
                },
            },
            {
                "kind": "message",
                "message": {"role": "tool", "tool_call_id": "call-1", "content": "ok"},
            },
            {
                "kind": "message",
                "message": {"role": "tool", "tool_call_id": "call-2", "content": "ok"},
            },
        ]
    )

    assert plan_yaml == "title: demo\nobjective: new\nsteps: []\n"




















def test_validate_plan_yaml_valid_done_when() -> None:
    data = {
        "title": "title",
        "objective": "objective",
        "steps": [
            {
                "label": "leaf",
                "done_when": ["condition 1", "condition 2"],
            }
        ],
    }

    assert validate_plan_yaml(data) == []


def test_validate_plan_yaml_invalid_done_when_type() -> None:
    data = {
        "title": "title",
        "objective": "objective",
        "steps": [{"label": "leaf", "done_when": "condition"}],
    }

    errors = validate_plan_yaml(data)

    assert any("done_when 必须是字符串列表" in error for error in errors)


def test_validate_plan_yaml_invalid_done_when_empty_item() -> None:
    data = {
        "title": "title",
        "objective": "objective",
        "steps": [{"label": "leaf", "done_when": ["condition", "  "]}],
    }

    errors = validate_plan_yaml(data)

    assert any("done_when[2] 不能为空" in error for error in errors)
