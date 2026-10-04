"""R08 source retirement preserves the independent builtin/Hub/session paths."""

from __future__ import annotations

import json
import os
from pathlib import Path
from types import SimpleNamespace

import pytest

from blade_agent.host._engine_helpers import (
    read_session_solution_managed_skills,
    write_session_skill_sources_manifest,
)
from blade_agent.host.skills.builtin_source import builtin_skill_metas
from blade_agent.host.skills.registry import SkillRegistry
from blade_agent.server.env_validation import validate_retired_skill_sources


@pytest.mark.parametrize("value", [None, "", " ", os.pathsep, f" {os.pathsep} "])
def test_unset_or_empty_retired_source_configuration_is_allowed(monkeypatch, value):
    if value is None:
        monkeypatch.delenv("BLADE_SKILL_PATHS", raising=False)
    else:
        monkeypatch.setenv("BLADE_SKILL_PATHS", value)
    validate_retired_skill_sources()


@pytest.mark.parametrize("value", ["/skills", "missing", f" {os.pathsep}/skills"])
def test_nonempty_retired_sources_fail_with_migration_guidance(monkeypatch, value):
    monkeypatch.setenv("BLADE_SKILL_PATHS", value)
    with pytest.raises(ValueError, match="BLADE_SKILL_PATHS.*删除.*Hub"):
        validate_retired_skill_sources()


def test_old_snapshot_survives_source_retirement(tmp_path: Path):
    skill = tmp_path / "org" / "demo"
    skill.mkdir(parents=True)
    (skill / "SKILL.md").write_text(
        "---\nname: org/demo\n---\nold snapshot", encoding="utf-8"
    )
    manifest = tmp_path / ".sources.json"
    manifest.write_text(
        json.dumps(
            {
                "version": 1,
                "synced_from_sources": ["org/demo"],
                "solution_managed_skills": ["org/managed"],
            }
        ),
        encoding="utf-8",
    )
    before = (skill / "SKILL.md").read_bytes()
    registry = SkillRegistry(registry_url="")
    assert [meta.skill_id for meta in registry.get_session_skills(tmp_path)] == [
        "org/demo"
    ]
    assert registry.resolve_skill("org/demo", tmp_path) is not None
    assert read_session_solution_managed_skills(tmp_path) == {"org/managed"}
    write_session_skill_sources_manifest(
        tmp_path, solution_managed_skills=["org/managed"]
    )
    assert "synced_from_sources" not in json.loads(manifest.read_text())
    assert (skill / "SKILL.md").read_bytes() == before


def test_builtin_catalog_is_independent_of_retired_sources(monkeypatch):
    monkeypatch.delenv("BLADE_SKILL_PATHS", raising=False)
    assert builtin_skill_metas()
    assert not hasattr(SkillRegistry(registry_url=""), "all_unique")


def test_hub_download_requires_explicit_session_destination(tmp_path, monkeypatch):
    registry = SkillRegistry(registry_url="https://hub.example")
    seen = []

    def download(_registry, skill_name, destination, **kwargs):
        seen.append((skill_name, destination))
        return SimpleNamespace(skill_id=skill_name)

    monkeypatch.setattr(
        "blade_agent.host.skills.registry.download_skill_impl", download
    )
    destination = tmp_path / "snapshot"
    registry.download_skill("org/demo", destination, registry_token="user-token")
    assert seen == [("org/demo", destination)]
    with pytest.raises(TypeError):
        registry.download_skill("org/demo")


def test_workers_prepare_only_builtin_skills(
    tmp_path, monkeypatch, offline_model_metadata
):
    from blade_agent.host.engine import Engine
    from blade_agent.host.llm import EngineConfig

    keys = []

    def prepare_once(**kwargs):
        keys.append(kwargs["key"])
        return kwargs["prepare"]()

    monkeypatch.setattr("blade_agent.host.engine.prepare_once", prepare_once)
    root = tmp_path / "workspace"
    root.mkdir()
    legacy = root / ".sandbox-skill-sources"
    legacy.mkdir()
    (legacy / "keep.txt").write_text("user data")
    for _ in range(2):
        Engine(workspace_path=root, config=EngineConfig(model="test-model"))
    assert keys == ["builtin-skills", "builtin-skills"]
    assert (legacy / "keep.txt").read_text() == "user data"
    assert not (root / ".blade" / "ready-sandbox-skill-sources.json").exists()


def test_installed_hub_validation_distinguishes_unavailable_catalog(monkeypatch):
    registry = SkillRegistry(registry_url="https://hub.example")

    def get(*args, **kwargs):
        raise OSError("Hub unavailable")

    monkeypatch.setattr("blade_agent.host.skills.registry.httpx.get", get)
    assert registry.list_installed_skills("token") == []
    with pytest.raises(ValueError, match="Hub 请求失败"):
        registry.list_installed_skills("token", require_success=True)


def test_primary_skill_prevalidation_uses_current_user_catalog(
    tmp_path, monkeypatch, offline_model_metadata
):
    from blade_agent.host.engine import Engine
    from blade_agent.host.llm import EngineConfig

    engine = Engine(workspace_path=tmp_path, config=EngineConfig(model="test-model"))
    tokens = []
    engine.set_solution_import_token_resolver(lambda user: f"token-{user}")

    def installed(token, **kwargs):
        tokens.append((token, kwargs))
        return []

    monkeypatch.setattr(engine.skill_registry, "list_installed_skills", installed)
    with pytest.raises(ValueError, match="找不到已安装的主技能"):
        engine.create_session(
            "primary", user_id="user-1", primary_skill_id="org/unknown"
        )
    assert tokens == [("token-user-1", {"require_success": True})]
    assert engine.session_manager.index.list_all() == []


def test_docker_provider_has_no_retired_source_mount_argument():
    import inspect
    from blade_agent.host.sandbox.docker import DockerSandboxProvider

    assert "skills_root" not in inspect.signature(DockerSandboxProvider).parameters


@pytest.mark.asyncio
async def test_refresh_invalidates_catalog_without_rewriting_snapshot(tmp_path):
    from blade_agent.server.routes import sessions

    root = tmp_path / "skills"
    root.mkdir()
    snapshot = root / "snapshot.txt"
    snapshot.write_text("unchanged")
    invalidated = []
    registry = SimpleNamespace(
        invalidate_session_skills=invalidated.append,
        get_session_skills=lambda path: [SimpleNamespace(skill_id="org/demo")],
    )
    manager = SimpleNamespace(
        read_mcp_sources=lambda *args, **kwargs: [],
        sandbox_skill_root=lambda session_id: root,
    )
    engine = SimpleNamespace(session_manager=manager, skill_registry=registry)
    from unittest.mock import patch

    with (
        patch.object(sessions, "get_engine", return_value=engine),
        patch.object(
            sessions, "_get_session_or_404", return_value=SimpleNamespace(user_id="u1")
        ),
    ):
        result = await sessions.refresh_session("s1", user_id="u1")
    assert result == {
        "mcp_sources": 0,
        "skills": {"copied": 0, "removed": 0, "preserved": 1},
    }
    assert invalidated == [root]
    assert snapshot.read_text() == "unchanged"


def test_incomplete_installed_catalog_cannot_reject_omitted_skill(monkeypatch):
    registry = SkillRegistry(registry_url="https://hub.example")
    response = SimpleNamespace(
        raise_for_status=lambda: None,
        json=lambda: {"total": 2, "skills": [{"id": "org/one"}]},
    )
    monkeypatch.setattr(
        "blade_agent.host.skills.registry.httpx.get", lambda *args, **kwargs: response
    )
    assert registry.list_installed_skills("token") == [{"id": "org/one"}]
    with pytest.raises(ValueError, match="Hub 请求失败"):
        registry.list_installed_skills("token", require_success=True)


def test_primary_builtin_alias_uses_existing_builtin_metadata(tmp_path):
    from blade_agent.host._engine_bound_skill import ensure_primary_skill_ready
    from blade_agent.host.skills.registry import SkillMeta

    snapshots = []
    manager = SimpleNamespace(
        sandbox_skill_root=lambda session_id: tmp_path,
        write_primary_skill_snapshot=lambda session_id, snapshot: snapshots.append(
            snapshot
        ),
    )

    def reject(*args, **kwargs):
        raise AssertionError("builtin selection must not download from Hub")

    ensure_primary_skill_ready(
        session_id="s1",
        primary_skill_id="builtin alias",
        user_workspace=tmp_path,
        session_manager=manager,
        skill_registry=SimpleNamespace(resolve_skill=reject),
        builtin_skills=(
            SkillMeta(skill_id="builtin/demo", display_name="builtin alias"),
        ),
    )
    assert snapshots[0]["skill_id"] == "builtin/demo"
