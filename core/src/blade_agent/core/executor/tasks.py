"""Plan YAML validation utilities."""

from __future__ import annotations

from typing import Any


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


def _check_no_circular_refs(data: Any, _seen: set[int] | None = None) -> None:
    """Detect circular references produced by YAML anchors/aliases."""
    if _seen is None:
        _seen = set()
    obj_id = id(data)
    if obj_id in _seen:
        raise ValueError("YAML 包含循环引用（anchor/alias），不允许")
    if isinstance(data, dict):
        _seen.add(obj_id)
        for v in data.values():
            _check_no_circular_refs(v, _seen)
        _seen.discard(obj_id)
    elif isinstance(data, list):
        _seen.add(obj_id)
        for item in data:
            _check_no_circular_refs(item, _seen)
        _seen.discard(obj_id)


def _validate_non_empty_string(
    value: Any, field_name: str, errors: list[str], prefix: str = ""
) -> str | None:
    path = f"{prefix}{field_name}"
    if not isinstance(value, str):
        errors.append(f"{path} 必须是非空字符串")
        return None
    stripped = value.strip()
    if not stripped:
        errors.append(f"{path} 不能为空")
        return None
    return stripped


def _validate_step_list(
    steps: Any, errors: list[str], prefix: str, require_non_empty: bool
) -> None:
    if not isinstance(steps, list):
        errors.append(f"{prefix} 必须是列表")
        return
    if require_non_empty and not steps:
        errors.append(f"{prefix} 不能为空")
        return

    for index, step in enumerate(steps, start=1):
        step_prefix = f"{prefix}[{index}]"
        if not isinstance(step, dict):
            errors.append(f"{step_prefix} 必须是对象")
            continue

        _validate_non_empty_string(
            step.get("label"), "label", errors, f"{step_prefix}."
        )

        skill = step.get("skill")
        if skill is not None:
            _validate_non_empty_string(skill, "skill", errors, f"{step_prefix}.")

        children = step.get("children")
        if "children" in step and not isinstance(children, list):
            errors.append(f"{step_prefix}.children 必须是列表")
            continue

        has_children = isinstance(children, list) and len(children) > 0
        if has_children and skill is None:
            errors.append(f"{step_prefix}.skill 为非叶子节点必填")
        status = step.get("status")
        if status is not None and status not in {"pending", "running", "done", "failed"}:
            errors.append(
                f"{step_prefix}.status 必须是 pending、running、done、failed 之一"
            )
        if has_children:
            _validate_step_list(children, errors, f"{step_prefix}.children", False)


def _extract_execution_steps(data: dict[str, Any]) -> list[dict[str, Any]] | None:
    """Extract steps from plan data."""
    steps = data.get("steps")
    if isinstance(steps, list):
        return steps
    return None


def validate_plan_yaml(data: Any) -> list[str]:
    """Validate parsed plan YAML data and return all error messages."""
    errors: list[str] = []

    if not isinstance(data, dict):
        return ["顶层结构必须是对象"]

    _validate_non_empty_string(data.get("title"), "title", errors)
    _validate_non_empty_string(data.get("objective"), "objective", errors)

    if "steps" in data:
        _validate_step_list(data.get("steps"), errors, "steps", True)

    if "steps" not in data:
        errors.append("steps 为必填字段")

    if "notes" in data:
        notes = data.get("notes")
        if not isinstance(notes, list):
            errors.append("notes 必须是字符串列表")
        else:
            for index, note in enumerate(notes, start=1):
                _validate_non_empty_string(note, "", errors, f"notes[{index}]")

    return errors


def format_step_list(
    steps: list[dict], *, indent: str = "", prefix: str = "- ", _number_prefix: str = ""
) -> list[str]:
    """Recursively format plan steps including nested children."""
    lines: list[str] = []
    for i, step in enumerate(steps, 1):
        label = str(step.get("label", "")).strip()
        skill = step.get("skill")
        skill_str = f" [[{skill}]]" if isinstance(skill, str) and skill.strip() else ""
        number = f"{_number_prefix}{i}"
        lines.append(f"{indent}{prefix}{number}. {label}{skill_str}")
        children = step.get("children")
        if isinstance(children, list) and children:
            lines.extend(
                format_step_list(
                    children,
                    indent=indent + "  ",
                    prefix=prefix,
                    _number_prefix=f"{number}.",
                )
            )
    return lines
