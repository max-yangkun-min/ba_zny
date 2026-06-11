"""Data models for software factory v2."""

from __future__ import annotations

from dataclasses import dataclass


@dataclass
class FactoryV2Project:
    id: int
    user_id: str
    name: str
    description: str
    dir_path: str
    create_mode: str  # "blank" | "local" | "gitea"
    gitea_repo: str
    status: str  # "running" | "pending" | "stopped"
    created_at: str
    updated_at: str


@dataclass
class FactoryV2Session:
    id: int
    project_id: int
    session_id: str
    session_type: str  # e.g. "requirements" | "ui_design" | "coding"
    label: str
    solution_id: str
    biz_role_id: str
    created_at: str
