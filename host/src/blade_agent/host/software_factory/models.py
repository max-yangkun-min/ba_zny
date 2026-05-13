"""Data models, constants, and helpers for software factory."""

from __future__ import annotations

import json
from dataclasses import dataclass


@dataclass(frozen=True, slots=True)
class ModuleBlueprint:
    key: str
    name: str
    required: bool
    order_index: int


MODULE_BLUEPRINTS: tuple[ModuleBlueprint, ...] = (
    ModuleBlueprint(key="requirements_discussion", name="需求讨论模块", required=True, order_index=1),
    ModuleBlueprint(key="ui_design", name="UI设计模块", required=False, order_index=2),
    ModuleBlueprint(key="technical_design", name="技术设计模块", required=False, order_index=3),
    ModuleBlueprint(key="work_split", name="分工模块", required=False, order_index=4),
    ModuleBlueprint(key="coding", name="代码开发模块", required=True, order_index=5),
)

_VALID_TRANSITIONS: dict[str, set[str]] = {
    "unassigned": {"in_progress"},
    "not_started": {"in_progress", "first_output"},
    "in_progress": {"first_output", "in_review", "completed"},
    "first_output": {"artifact_submitted", "in_review", "completed"},
    "artifact_submitted": {"artifact_submitted", "in_review", "completed"},
    "in_review": {"completed", "in_progress"},
    "completed": {"in_progress"},
}

_OUTPUT_STATUSES = {"first_output", "artifact_submitted", "has_output"}


def get_current_module_status(timeline_json: str, session_id: str | None) -> str:
    if not session_id:
        return "unassigned"
    if not timeline_json or timeline_json == "[]":
        return "not_started"
    try:
        events = json.loads(timeline_json)
        if not isinstance(events, list) or len(events) == 0:
            return "not_started"
        return str(events[-1].get("status", "not_started"))
    except Exception:
        return "not_started"


def get_current_round(timeline_json: str) -> int:
    try:
        events = json.loads(timeline_json)
        if isinstance(events, list) and events:
            return int(events[-1].get("round", 1))
    except Exception:
        pass
    return 1


@dataclass(frozen=True, slots=True)
class SoftwareFactoryTopicModule:
    software_id: int
    topic_key: str
    topic_title: str
    topic_description: str
    module_key: str
    module_name: str
    required: bool
    enabled: bool
    order_index: int
    session_id: str | None
    sub_key: str
    label: str
    opt: str
    assignee_name: str | None
    assignee_type: str | None
    timeline_json: str
    created_at: str
    updated_at: str


@dataclass(frozen=True, slots=True)
class SoftwareFactorySoftware:
    id: int
    user_id: str
    name: str
    description: str
    issue_session_id: str | None
    created_at: str
    updated_at: str
    topic_modules: list[SoftwareFactoryTopicModule]


@dataclass(frozen=True, slots=True)
class SoftwareFactorySharedFile:
    id: int
    software_id: int
    module_key: str
    module_name: str
    session_id: str
    file_path: str
    file_name: str
    created_at: str
    updated_at: str


@dataclass(frozen=True, slots=True)
class SoftwareFactoryTopic:
    id: int
    software_id: int
    topic_key: str
    title: str
    description: str
    order_index: int
    created_at: str
    updated_at: str
