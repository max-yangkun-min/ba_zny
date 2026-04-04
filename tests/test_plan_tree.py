from __future__ import annotations

import copy
from typing import Any

import yaml

from blade_agent.host.orchestrator.tasks import assign_step_ids


def _apply_statuses_from_yaml(content: str, statuses: dict[str, str]) -> list[dict[str, Any]]:
    data = yaml.safe_load(content)
    assert isinstance(data, dict)
    raw_steps = data["steps"]
    assert isinstance(raw_steps, list)
    numbered_steps = assign_step_ids(copy.deepcopy(raw_steps))

    def _build(raw_step: dict[str, Any], numbered_step: dict[str, Any]) -> dict[str, Any]:
        step_id = str(raw_step.get("id") or "").strip() or str(numbered_step["id"])
        raw_children = raw_step.get("children") if isinstance(raw_step.get("children"), list) else []
        numbered_children = (
            numbered_step.get("children") if isinstance(numbered_step.get("children"), list) else []
        )
        return {
            "id": step_id,
            "status": statuses.get(step_id, "pending"),
            "children": [
                _build(child, numbered_child)
                for child, numbered_child in zip(raw_children, numbered_children, strict=False)
            ],
        }

    return [
        _build(raw_step, numbered_step)
        for raw_step, numbered_step in zip(raw_steps, numbered_steps, strict=False)
    ]


def test_plan_tree_status_map_matches_explicit_step_id_before_array_index() -> None:
    steps = _apply_statuses_from_yaml(
        """
title: demo
objective: ship it
steps:
  - id: phase-a
    label: first step
  - label: second step
    children:
      - id: explicit-child
        label: nested step
""".strip(),
        {
            "1": "done",
            "2": "failed",
            "phase-a": "running",
            "explicit-child": "done",
        },
    )

    assert steps == [
        {
            "id": "phase-a",
            "status": "running",
            "children": [],
        },
        {
            "id": "2",
            "status": "failed",
            "children": [
                {
                    "id": "explicit-child",
                    "status": "done",
                    "children": [],
                }
            ],
        },
    ]
