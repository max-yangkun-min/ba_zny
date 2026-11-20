"""Read-only task projection for legacy planning history."""

from __future__ import annotations

import copy
import json
import re
from typing import Any

import yaml


def assign_step_ids(steps: list[dict], prefix: str = "") -> list[dict]:
    """Assign hierarchical ids to plan steps via deterministic DFS numbering."""
    for index, step in enumerate(steps, 1):
        if not isinstance(step, dict):
            continue
        step_id = f"{prefix}{index}" if not prefix else f"{prefix}.{index}"
        step["id"] = step_id
        children = step.get("children")
        if isinstance(children, list) and children:
            assign_step_ids(children, step_id)
    return steps


_TASK_STATUS_MAP = {
    "pending": "pending",
    "running": "in_progress",
    "done": "done",
    "failed": "failed",
    "skipped": "skipped",
}
_PLAN_FILE_TOOLS = frozenset({"Write", "Edit"})


def _normalize_task_status(value: Any) -> str:
    if not isinstance(value, str):
        return "pending"
    return _TASK_STATUS_MAP.get(value.strip().lower(), "pending")


def _is_plan_yaml_path(path: Any) -> bool:
    if not isinstance(path, str):
        return False
    normalized = path.strip()
    return normalized == "PLAN.yaml" or normalized.endswith("/PLAN.yaml")


def _load_json_arguments(raw: Any) -> dict[str, Any] | None:
    if not isinstance(raw, str) or not raw.strip():
        return None
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError:
        return None
    return parsed if isinstance(parsed, dict) else None


def _tool_result_has_error(raw: Any) -> bool:
    if not isinstance(raw, str) or not raw:
        return False
    if '"Cancelled by user"' in raw:
        return True
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError:
        return raw.startswith("错误")
    if not isinstance(parsed, dict):
        return False
    if parsed.get("error"):
        return True
    nested = parsed.get("result")
    return isinstance(nested, dict) and bool(nested.get("error"))


def _apply_plan_edit(plan_yaml: str, arguments: dict[str, Any]) -> str:
    edits = arguments.get("edits")
    if isinstance(edits, list):
        updated = plan_yaml
        for edit in edits:
            if not isinstance(edit, dict):
                continue
            old_text = edit.get("old_text")
            new_text = edit.get("new_text")
            if not isinstance(old_text, str) or not isinstance(new_text, str):
                continue
            if not updated:
                continue
            next_updated = _apply_plan_replace_edit(
                updated,
                old_text,
                new_text,
                replace_all=edit.get("all") is True,
            )
            if next_updated is not None:
                updated = next_updated
        return updated

    old_string = arguments.get("old_string")
    new_string = arguments.get("new_string")
    if not isinstance(old_string, str) or not isinstance(new_string, str):
        return plan_yaml
    if not plan_yaml or old_string not in plan_yaml:
        return plan_yaml
    return plan_yaml.replace(old_string, new_string, 1)


def _apply_plan_replace_edit(
    content: str,
    old_text: str,
    new_text: str,
    *,
    replace_all: bool,
) -> str | None:
    old_normalized = old_text.replace("\r\n", "\n")
    new_normalized = new_text.replace("\r\n", "\n")
    if not old_normalized:
        return None
    if old_normalized in content:
        return (
            content.replace(old_normalized, new_normalized)
            if replace_all
            else content.replace(old_normalized, new_normalized, 1)
        )

    parts = re.split(r"(\s+)", old_normalized)
    pattern = "".join(r"\s+" if part.isspace() else re.escape(part) for part in parts if part)
    if not pattern:
        return None
    matches = list(re.finditer(pattern, content))
    if len(matches) != 1:
        return None
    match = matches[0]
    return content[: match.start()] + new_normalized + content[match.end() :]


def plan_data_to_tasks(data: Any) -> list[dict[str, Any]]:
    if not isinstance(data, dict):
        return []
    raw_steps = data.get("steps")
    if not isinstance(raw_steps, list):
        return []

    steps = assign_step_ids(copy.deepcopy(raw_steps))
    tasks: list[dict[str, Any]] = []

    def _walk(current_steps: list[Any]) -> None:
        for step in current_steps:
            if not isinstance(step, dict):
                continue
            step_id = str(step.get("id") or "").strip()
            if not step_id:
                continue
            label = str(step.get("label") or "").strip()
            skill = step.get("skill")
            tasks.append(
                {
                    "id": step_id,
                    "goal": label,
                    "skills": [str(skill).strip()]
                    if isinstance(skill, str) and skill.strip()
                    else [],
                    "depends_on": [],
                    "status": _normalize_task_status(step.get("status")),
                    "result_summary": "",
                    "number": step_id,
                }
            )
            children = step.get("children")
            if isinstance(children, list):
                _walk(children)

    _walk(steps)
    return tasks


def load_tasks_from_plan_yaml(plan_yaml: str) -> list[dict[str, Any]]:
    if not isinstance(plan_yaml, str) or not plan_yaml.strip():
        return []
    try:
        parsed = yaml.safe_load(plan_yaml)
    except yaml.YAMLError:
        return []
    return plan_data_to_tasks(parsed)


def extract_plan_yaml_from_history_entries(entries: list[dict[str, Any]]) -> str:
    if not entries:
        return ""

    tool_results: dict[str, str] = {}
    for entry in entries:
        if entry.get("kind") != "message":
            continue
        message = entry.get("message")
        if not isinstance(message, dict) or message.get("role") != "tool":
            continue
        tool_call_id = message.get("tool_call_id")
        if isinstance(tool_call_id, str):
            tool_results[tool_call_id] = str(message.get("content") or "")

    plan_yaml = ""
    for entry in entries:
        kind = str(entry.get("kind") or "message")
        if kind == "plan_status":
            data = entry.get("data")
            if isinstance(data, dict) and isinstance(data.get("plan_yaml"), str):
                plan_yaml = data["plan_yaml"]
            continue
        if kind != "message":
            continue

        message = entry.get("message")
        if not isinstance(message, dict) or message.get("role") != "assistant":
            continue
        for tool_call in message.get("tool_calls", []) or []:
            if not isinstance(tool_call, dict):
                continue
            function = tool_call.get("function")
            if not isinstance(function, dict):
                continue

            tool_name = str(function.get("name") or "")
            if tool_name not in _PLAN_FILE_TOOLS and tool_name != "ExitPlanMode":
                continue
            tool_call_id = str(tool_call.get("id") or "")
            result = tool_results.get(tool_call_id, "")
            if _tool_result_has_error(result):
                continue

            if tool_name == "ExitPlanMode":
                try:
                    payload = json.loads(result)
                except json.JSONDecodeError:
                    continue
                if isinstance(payload, dict) and isinstance(payload.get("plan"), str):
                    plan_yaml = payload["plan"]
                continue

            arguments = _load_json_arguments(function.get("arguments"))
            if not isinstance(arguments, dict):
                continue
            if tool_name == "Edit":
                path_argument = arguments.get("path") or arguments.get("file_path")
            else:
                path_argument = arguments.get("file_path")
            if not _is_plan_yaml_path(path_argument):
                continue

            if tool_name == "Write":
                content = arguments.get("content")
                if isinstance(content, str):
                    plan_yaml = content
                continue

            if tool_name == "Edit":
                plan_yaml = _apply_plan_edit(plan_yaml, arguments)

    return plan_yaml
