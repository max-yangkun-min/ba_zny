"""Shared dataclasses for skill metadata.

These are split out from registry.py so that frontmatter.py can import them
without creating a cycle (registry.py imports frontmatter.py).
"""

from __future__ import annotations

from dataclasses import dataclass


@dataclass(slots=True, frozen=True)
class StepSpec:
    n: int
    label: str


@dataclass(slots=True, frozen=True)
class StageSpec:
    id: str
    name: str
    steps: tuple[StepSpec, ...]


@dataclass(slots=True, frozen=True)
class ParallelMode:
    id: str
    name: str
    prompt_hint: str
