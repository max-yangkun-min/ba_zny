"""Pure records shared by explicit mode changes and runner admission.

Building a transition must not persist history or change the session index.
The caller owns the session lock and commits the returned records together.
"""
from __future__ import annotations

from typing import Any

from blade_agent.host.sessions.modes import ModeId

from .tasks import load_tasks_from_plan_yaml


def build_mode_transition(
    current_mode: ModeId | str,
    target_mode: ModeId | str,
    *,
    plan_yaml: str = "",
    plan_summary: str = "",
) -> dict[str, Any]:
    current, target = ModeId(str(current_mode)), ModeId(str(target_mode))
    records: list[dict[str, Any]] = []
    result: dict[str, Any] = {
        "from_mode": current.value,
        "to_mode": target.value,
        "records": records,
    }
    if current == target:
        return result
    if current == ModeId.PLANNING:
        tasks = load_tasks_from_plan_yaml(plan_yaml)
        records.extend([
            {"kind": "plan_status", "loop_name": "root", "data": {
                "plan_yaml": plan_yaml, "statuses": {},
            }},
            {"kind": "planning_summary", "loop_name": "root", "message": {
                "role": "user", "content": f"<planning-summary>\n{plan_summary}\n</planning-summary>",
            }},
        ])
        result.update(plan_summary=plan_summary, tasks=tasks)
    records.append({"kind": "mode_change", "loop_name": "root", "data": {
        "from": current.value, "to": target.value,
    }})
    return result
