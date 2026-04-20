"""SKILL.md frontmatter parsing helpers.

Extracted from registry.py to keep that file under the 900-line CI limit.
All functions here are pure (no side effects beyond logging) and safe to
import from anywhere inside the skills package.
"""

from __future__ import annotations

import logging
import re
from pathlib import Path
from typing import Any

import yaml

from ._types import ParallelMode, StageSpec, StepSpec

logger = logging.getLogger(__name__)

_STEP_FILENAME_RE = re.compile(r"^step(\d+)_")


def parse_frontmatter(text: str) -> dict[str, Any]:
    """Parse YAML frontmatter, preserving nested dict/list structures.

    `sandbox` is flattened to the legacy `sandbox.type` string key for
    backward compat with existing callers; other values keep their
    original YAML types (str/int/list/dict).
    """
    try:
        data = yaml.safe_load(text) or {}
    except Exception:
        return {}
    if not isinstance(data, dict):
        return {}

    result: dict[str, Any] = {}
    for key, value in data.items():
        if key == "sandbox" and isinstance(value, dict):
            sandbox_type = value.get("type")
            if sandbox_type is not None:
                result["sandbox.type"] = str(sandbox_type)
            continue
        if value is None:
            continue
        result[str(key)] = value
    return result


def extract_skill_attrs_from_content(
    content: str,
    fallback_name: str = "",
) -> tuple[str, str, str, str, tuple[StageSpec, ...], tuple[ParallelMode, ...]]:
    """Parse SKILL.md content, returning the 6-tuple used by the registry."""
    fm_match = re.match(r"^---\n(.*?)\n---\n", content, re.DOTALL)
    if not fm_match:
        return fallback_name, "", "default", "", (), ()
    frontmatter = parse_frontmatter(fm_match.group(1))
    name = str(frontmatter.get("name", fallback_name)).strip()
    description = str(frontmatter.get("description", "")).strip()
    sandbox_type = (
        str(frontmatter.get("sandbox.type", frontmatter.get("sandbox_type", "default"))).strip()
        or "default"
    )
    agent = str(frontmatter.get("agent", "")).strip()
    stages = extract_stages(frontmatter)
    parallel_modes = extract_parallel_modes(frontmatter)
    return name, description, sandbox_type, agent, stages, parallel_modes


def extract_skill_meta_from_content(content: str, fallback_name: str = "") -> tuple[str, str]:
    """Back-compat tuple of just (name, description)."""
    name, description, *_ = extract_skill_attrs_from_content(content, fallback_name)
    return name, description


def extract_stages(frontmatter: dict[str, Any]) -> tuple[StageSpec, ...]:
    """Parse `stages[]` from frontmatter; per-element validation, invalid entries skipped.

    Each stage requires `id` (str) and `name` (str). Each step under
    `stages[].steps[]` requires `n` (int-coercible) and `label` (str).
    Anything malformed is silently skipped rather than raising.
    """
    raw = frontmatter.get("stages")
    if not isinstance(raw, list):
        return ()
    stages: list[StageSpec] = []
    for entry in raw:
        if not isinstance(entry, dict):
            continue
        stage_id = entry.get("id")
        stage_name = entry.get("name")
        if not isinstance(stage_id, str) or not stage_id.strip():
            continue
        if not isinstance(stage_name, str) or not stage_name.strip():
            continue
        steps_raw = entry.get("steps")
        if not isinstance(steps_raw, list):
            continue
        steps: list[StepSpec] = []
        for item in steps_raw:
            if not isinstance(item, dict):
                continue
            if "n" not in item or "label" not in item:
                continue
            try:
                step_n = int(item["n"])
            except (TypeError, ValueError):
                continue
            label = item["label"]
            if not isinstance(label, str) or not label.strip():
                continue
            steps.append(StepSpec(n=step_n, label=label.strip()))
        stages.append(
            StageSpec(
                id=stage_id.strip(),
                name=stage_name.strip(),
                steps=tuple(steps),
            )
        )
    return tuple(stages)


def extract_parallel_modes(frontmatter: dict[str, Any]) -> tuple[ParallelMode, ...]:
    """Parse `parallel_modes[]` from frontmatter; malformed entries skipped."""
    raw = frontmatter.get("parallel_modes")
    if not isinstance(raw, list):
        return ()
    modes: list[ParallelMode] = []
    for entry in raw:
        if not isinstance(entry, dict):
            continue
        mode_id = entry.get("id")
        mode_name = entry.get("name")
        prompt_hint = entry.get("prompt_hint")
        if not isinstance(mode_id, str) or not mode_id.strip():
            continue
        if not isinstance(mode_name, str) or not mode_name.strip():
            continue
        if not isinstance(prompt_hint, str) or not prompt_hint.strip():
            continue
        modes.append(
            ParallelMode(
                id=mode_id.strip(),
                name=mode_name.strip(),
                prompt_hint=prompt_hint.strip(),
            )
        )
    return tuple(modes)


def scan_script_step_numbers(source_dir: Path) -> set[int]:
    """Return the set of step numbers implied by scripts/step{N}_*.py filenames.

    Returns an empty set if the scripts directory doesn't exist. Used only
    for sanity-checking `stages[].steps[].n` declarations.
    """
    scripts_dir = source_dir / "scripts"
    if not scripts_dir.is_dir():
        return set()
    numbers: set[int] = set()
    for entry in scripts_dir.iterdir():
        if not entry.is_file() or entry.suffix != ".py":
            continue
        match = _STEP_FILENAME_RE.match(entry.name)
        if not match:
            continue
        try:
            numbers.add(int(match.group(1)))
        except ValueError:
            continue
    return numbers


def warn_unknown_stage_steps(source_dir: Path, stages: tuple[StageSpec, ...]) -> None:
    """Warn (don't raise) when stages[].steps[].n references missing script files."""
    script_numbers = scan_script_step_numbers(source_dir)
    if not script_numbers:
        return
    declared: set[int] = {step.n for stage in stages for step in stage.steps}
    unknown = sorted(declared - script_numbers)
    if unknown:
        logger.warning(
            "skill %s declares stages[].steps.n=%s which have no matching scripts/step{n}_*.py file",
            source_dir,
            unknown,
        )
