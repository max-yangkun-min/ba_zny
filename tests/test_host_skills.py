from __future__ import annotations

import io
import zipfile
from pathlib import Path
from typing import Any

import pytest

from blade_agent.host.skills import (
    SkillMeta,
    SkillPathConflictError,
    SkillRegistry,
    canonical_to_disk,
    get_skill_metadata_with_resources,
)
from tests._helpers import make_skill_disk_path


def _write_skill_doc(
    skills_dir: Path, dir_name: str | Path, title: str, description: str
) -> None:
    skill_dir = skills_dir / dir_name
    skill_dir.mkdir(parents=True, exist_ok=True)
    (skill_dir / "SKILL.md").write_text(
        f"---\nname: {title}\ndescription: {description}\n---\nbody\n",
        encoding="utf-8",
    )


def test_source_scan_ignores_reference_markdown_with_skill_frontmatter(tmp_path: Path) -> None:
    _write_skill_doc(tmp_path, "demo", "demo", "real skill")
    docs = tmp_path / "demo" / "docs"
    docs.mkdir()
    (docs / "notes.md").write_text(
        "---\nname: accidental-skill\ndescription: reference\n---\nbody\n",
        encoding="utf-8",
    )

    registry = SkillRegistry(tmp_path, registry_url="")

    assert registry.count == 1
    assert registry.all_unique()[0].skill_id == "demo"


def test_session_skill_catalog_is_cached_until_explicitly_invalidated(
    tmp_path: Path,
) -> None:
    session_root = tmp_path / "session" / ".agents" / "skills"
    _write_skill_doc(session_root, "demo", "demo", "old")
    registry = SkillRegistry((), registry_url="")

    assert registry.get_session_skills(session_root)[0].description == "old"
    _write_skill_doc(session_root, "demo", "demo", "new")
    assert registry.get_session_skills(session_root)[0].description == "old"

    registry.invalidate_session_skills(session_root)
    assert registry.get_session_skills(session_root)[0].description == "new"


def test_session_skill_catalog_expires_after_one_idle_hour(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    session_root = tmp_path / "session" / ".agents" / "skills"
    _write_skill_doc(session_root, "demo", "demo", "old")
    registry = SkillRegistry((), registry_url="")
    now = 0.0
    monkeypatch.setattr("blade_agent.host.skills.registry.time.monotonic", lambda: now)

    assert registry.get_session_skills(session_root)[0].description == "old"
    _write_skill_doc(session_root, "demo", "demo", "new")
    now = 3601.0

    assert registry.get_session_skills(session_root)[0].description == "new"


def test_update_session_skill_atomically_replaces_only_requested_skill(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    session_root = tmp_path / "session" / ".agents" / "skills"
    _write_skill_doc(session_root, Path("org") / "demo", "org/demo", "old")
    _write_skill_doc(session_root, Path("org") / "other", "org/other", "keep")
    registry = SkillRegistry((), registry_url="https://skills.example")
    current = next(
        item
        for item in registry.get_session_skills(session_root)
        if item.skill_id == "org/demo"
    )

    def download(skill_name, dest_dir, **_kwargs):  # noqa: ANN001
        assert skill_name == "org/demo"
        _write_skill_doc(dest_dir, Path("org") / "demo", "org/demo", "new")
        source = dest_dir / "org" / "demo"
        return SkillMeta(
            skill_id="org/demo",
            dir_name="org/demo",
            source_root=dest_dir,
            source_dir=source,
            md_path=str(source / "SKILL.md"),
        )

    monkeypatch.setattr(registry, "download_skill", download)
    updated = registry.update_session_skill(current, session_root)

    assert updated is not None
    assert updated.description == "new"
    descriptions = {
        item.skill_id: item.description
        for item in registry.get_session_skills(session_root)
    }
    assert descriptions == {"org/demo": "new", "org/other": "keep"}


def test_update_session_skill_preserves_old_version_on_invalid_download(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    session_root = tmp_path / "session" / ".agents" / "skills"
    _write_skill_doc(session_root, Path("org") / "demo", "org/demo", "old")
    registry = SkillRegistry((), registry_url="https://skills.example")
    current = registry.get_session_skills(session_root)[0]

    def download(_skill_name, dest_dir, **_kwargs):  # noqa: ANN001
        _write_skill_doc(dest_dir, Path("other") / "demo", "other/demo", "bad")
        source = dest_dir / "other" / "demo"
        return SkillMeta(
            skill_id="other/demo",
            dir_name="other/demo",
            source_dir=source,
            md_path=str(source / "SKILL.md"),
        )

    monkeypatch.setattr(registry, "download_skill", download)
    with pytest.raises(ValueError, match="different Skill"):
        registry.update_session_skill(current, session_root)

    registry.invalidate_session_skills(session_root)
    assert registry.get_session_skills(session_root)[0].description == "old"


def test_skill_registry_search_prefers_session_then_builtin(tmp_path: Path) -> None:
    builtin_dir = tmp_path / "builtin"
    session_dir = tmp_path / "session"
    _write_skill_doc(
        builtin_dir,
        make_skill_disk_path("builtin", "ops"),
        "builtin/ops",
        "内置运维技能",
    )
    _write_skill_doc(
        session_dir / ".agents" / "skills",
        make_skill_disk_path("session", "ops"),
        "session/ops",
        "会话运维技能",
    )
    registry = SkillRegistry(builtin_dir, registry_url="")

    results = registry.search("运维", session_dir=session_dir)

    assert [item.skill_id for item in results[:2]] == ["session/ops", "builtin/ops"]


def test_skill_registry_resolve_skill_checks_session_then_builtin_then_remote(
    tmp_path: Path,
    monkeypatch,
) -> None:
    builtin_dir = tmp_path / "builtin"
    dest_dir = tmp_path / "session" / ".agents" / "skills"
    _write_skill_doc(
        builtin_dir, make_skill_disk_path("builtin", "ops"), "builtin/ops", "内置技能"
    )
    registry = SkillRegistry(builtin_dir, registry_url="https://skills.example")

    existing_dir = dest_dir / canonical_to_disk("custom/ops")
    _write_skill_doc(
        dest_dir, existing_dir.relative_to(dest_dir), "custom/ops", "会话技能"
    )
    resolved_existing = registry.resolve_skill("custom/ops", dest_dir)
    assert resolved_existing is not None
    assert resolved_existing.skill_id == "custom/ops"

    resolved_builtin = registry.resolve_skill("builtin/ops", dest_dir)
    assert resolved_builtin is not None
    assert (dest_dir / canonical_to_disk("builtin/ops") / "SKILL.md").exists()

    class FakeResponse:
        def __init__(self, *, content: bytes) -> None:
            self.content = content
            self.headers: dict[str, str] = {}

        def raise_for_status(self) -> None:
            return None

    def fake_httpx_get(url: str, *args: Any, **kwargs: Any) -> FakeResponse:
        assert url.endswith("/api/skills/remote/ops/download")
        buffer = io.BytesIO()
        with zipfile.ZipFile(buffer, "w") as zf:
            zf.writestr(
                "ops/SKILL.md",
                "---\nname: remote/ops\ndescription: 远程技能\n---\nbody\n",
            )
        return FakeResponse(content=buffer.getvalue())

    monkeypatch.setattr("blade_agent.host.skills.registry.httpx.get", fake_httpx_get)
    resolved_remote = registry.resolve_skill("remote/ops", dest_dir)

    assert resolved_remote is not None
    assert resolved_remote.skill_id == "remote/ops"
    assert (dest_dir / canonical_to_disk("remote/ops") / "SKILL.md").exists()


def test_skill_registry_auto_search_and_session_skill_listing(tmp_path: Path) -> None:
    builtin_dir = tmp_path / "builtin"
    session_dir = tmp_path / "session"
    _write_skill_doc(
        builtin_dir,
        make_skill_disk_path("builtin", "skill-a"),
        "builtin/skill-a",
        "用于修复代码问题",
    )
    _write_skill_doc(
        session_dir / ".agents" / "skills",
        make_skill_disk_path("session", "skill-b"),
        "session/skill-b",
        "用于会话调试",
    )
    registry = SkillRegistry(builtin_dir, registry_url="")

    session_skills = registry.get_session_skills(session_dir)
    auto_results = registry.auto_search(
        "请帮我修复代码里的问题", session_dir=session_dir
    )
    skipped = registry.auto_search("你好", session_dir=session_dir)

    assert [item.skill_id for item in session_skills] == ["session/skill-b"]
    # Local Skills are already present in <available_skills>; automatic recall
    # searches Blade Hub only and therefore returns nothing while offline.
    assert auto_results == []
    assert skipped == []


def test_skill_registry_hub_search_is_not_limited_by_scenario_candidates(
    tmp_path: Path,
    monkeypatch,
) -> None:
    registry = SkillRegistry(
        tmp_path / "builtin", registry_url="https://skills.example"
    )
    session_dir = tmp_path / "session"
    scenario_dir = session_dir / ".agent" / "scenario"
    scenario_dir.mkdir(parents=True, exist_ok=True)
    (scenario_dir / "config.json").write_text(
        '{"skills":["daily/Office文档生成","ops/debug"]}',
        encoding="utf-8",
    )

    captured: dict[str, Any] = {}

    class _FakeResponse:
        def raise_for_status(self) -> None:
            return None

        def json(self) -> dict[str, Any]:
            return {"results": []}

    def _fake_httpx_get(url: str, *args: Any, **kwargs: Any) -> _FakeResponse:
        captured["url"] = url
        captured["params"] = kwargs.get("params")
        return _FakeResponse()

    monkeypatch.setattr("blade_agent.host.skills.registry.httpx.get", _fake_httpx_get)

    results = registry.search("写文档", session_dir=session_dir, registry_token="token")

    assert results == []
    assert captured["url"].endswith("/api/skills/search")
    assert "installed_only" not in captured["params"]
    assert "candidates" not in captured["params"]


def test_hub_search_groups_installed_results_first(tmp_path: Path, monkeypatch) -> None:
    registry = SkillRegistry(
        tmp_path / "builtin", registry_url="https://skills.example"
    )

    class _FakeResponse:
        def raise_for_status(self) -> None:
            return None

        def json(self) -> dict[str, Any]:
            return {
                "results": [
                    {
                        "id": "org/best-match",
                        "name": "best-match",
                        "description": "最相关但未安装",
                        "score": 10,
                        "is_installed": False,
                    },
                    {
                        "id": "org/installed",
                        "name": "installed",
                        "description": "已安装",
                        "score": 8,
                        "is_installed": True,
                    },
                ]
            }

    monkeypatch.setattr(
        "blade_agent.host.skills.registry.httpx.get",
        lambda *_args, **_kwargs: _FakeResponse(),
    )

    results = registry.search_hub("分析", registry_token="token")

    assert [item.skill_id for item in results] == ["org/installed", "org/best-match"]
    assert [item.installed for item in results] == [True, False]


def test_install_hub_skill_calls_user_install_api(tmp_path: Path, monkeypatch) -> None:
    registry = SkillRegistry(
        tmp_path / "builtin", registry_url="https://skills.example"
    )
    captured: dict[str, Any] = {}

    class _FakeResponse:
        def raise_for_status(self) -> None:
            return None

    def _post(url: str, **kwargs: Any) -> _FakeResponse:
        captured.update(url=url, headers=kwargs.get("headers"))
        return _FakeResponse()

    monkeypatch.setattr("blade_agent.host.skills.registry.httpx.post", _post)

    registry.install_hub_skill("org/demo", registry_token="token")

    assert captured["url"].endswith("/api/me/skills/org/demo/install")
    assert captured["headers"]["Authorization"] == "Bearer token"


def test_skill_registry_search_without_scenario_config_skips_candidates(
    tmp_path: Path,
    monkeypatch,
) -> None:
    registry = SkillRegistry(
        tmp_path / "builtin", registry_url="https://skills.example"
    )
    session_dir = tmp_path / "session"
    session_dir.mkdir(parents=True, exist_ok=True)
    captured: dict[str, Any] = {}

    class _FakeResponse:
        def raise_for_status(self) -> None:
            return None

        def json(self) -> dict[str, Any]:
            return {"results": []}

    def _fake_httpx_get(url: str, *args: Any, **kwargs: Any) -> _FakeResponse:
        captured["params"] = kwargs.get("params")
        return _FakeResponse()

    monkeypatch.setattr("blade_agent.host.skills.registry.httpx.get", _fake_httpx_get)

    results = registry.search("写文档", session_dir=session_dir, registry_token="token")

    assert results == []
    assert "candidates" not in captured["params"]


def test_skill_registry_fetch_remote_content_sends_registry_token(
    tmp_path: Path,
    monkeypatch,
) -> None:
    registry = SkillRegistry(
        tmp_path / "builtin", registry_url="https://skills.example"
    )
    captured: dict[str, Any] = {}

    class _FakeResponse:
        def raise_for_status(self) -> None:
            return None

        def json(self) -> dict[str, Any]:
            return {"content": "---\nname: demo\n---\nbody\n"}

    def _fake_httpx_get(url: str, *args: Any, **kwargs: Any) -> _FakeResponse:
        captured["url"] = url
        captured["headers"] = kwargs.get("headers")
        return _FakeResponse()

    monkeypatch.setattr("blade_agent.host.skills.registry.httpx.get", _fake_httpx_get)

    content = registry.fetch_remote_content("user123/private", registry_token="token")

    assert content == "---\nname: demo\n---\nbody\n"
    assert captured["url"].endswith("/api/skills/user123/private")
    assert captured["headers"]["Authorization"] == "Bearer token"


def test_skill_registry_list_remote_scenario_resources(
    tmp_path: Path,
    monkeypatch,
) -> None:
    registry = SkillRegistry(
        tmp_path / "builtin", registry_url="https://skills.example"
    )
    captured: dict[str, Any] = {}

    class _FakeResponse:
        def raise_for_status(self) -> None:
            return None

        def json(self) -> dict[str, Any]:
            return {
                "items": [
                    {
                        "id": "scenario-1",
                        "name": "写PPT场景",
                        "description": "自动生成 PPT 初稿",
                        "config": {
                            "prompt_template": "请根据输入生成 PPT：{user_input}",
                            "skills": ["daily/Office文档生成"],
                            "preview_urls": [
                                {"name": "预览", "url": "https://example.com"}
                            ],
                            "init_script": "echo init",
                            "icon": "briefcase",
                        },
                    }
                ]
            }

    def _fake_httpx_get(url: str, *args: Any, **kwargs: Any) -> _FakeResponse:
        captured["url"] = url
        captured["params"] = kwargs.get("params")
        captured["headers"] = kwargs.get("headers")
        return _FakeResponse()

    monkeypatch.setattr("blade_agent.host.skills.registry.httpx.get", _fake_httpx_get)

    items = registry.list_remote_scenario_resources("token", limit=50)

    assert captured["url"].endswith("/api/me/resources")
    assert captured["params"]["type"] == "scenario"
    assert captured["headers"]["Authorization"] == "Bearer token"
    assert len(items) == 1
    assert items[0]["name"] == "写PPT场景"
    assert items[0]["skills"] == ["daily/Office文档生成"]
    assert items[0]["preview_urls"] == [{"name": "预览", "url": "https://example.com"}]


def test_skill_registry_list_remote_scenario_resources_fallback_to_extra_skills(
    tmp_path: Path,
    monkeypatch,
) -> None:
    registry = SkillRegistry(
        tmp_path / "builtin", registry_url="https://skills.example"
    )

    class _FakeResponse:
        def raise_for_status(self) -> None:
            return None

        def json(self) -> dict[str, Any]:
            return {
                "items": [
                    {
                        "id": "scenario-2",
                        "name": "日常",
                        "description": "日常场景",
                        "config": {},
                        "extra": {
                            "skills": [
                                "daily/Office文档生成",
                                "daily/PPT演示文稿生成与编辑",
                            ]
                        },
                    }
                ]
            }

    def _fake_httpx_get(url: str, *args: Any, **kwargs: Any) -> _FakeResponse:
        return _FakeResponse()

    monkeypatch.setattr("blade_agent.host.skills.registry.httpx.get", _fake_httpx_get)

    items = registry.list_remote_scenario_resources("token", limit=50)

    assert len(items) == 1
    assert items[0]["name"] == "日常"
    assert items[0]["skills"] == ["daily/Office文档生成", "daily/PPT演示文稿生成与编辑"]


def test_get_skill_metadata_with_resources_prefers_skill_id_file(
    tmp_path: Path,
) -> None:
    skill_dir = tmp_path / "skill_data"
    skill_dir.mkdir(parents=True, exist_ok=True)
    (skill_dir / "SKILL.md").write_text(
        "---\nname: 航母编队多轴反舰饱和打击\ndescription: 说明\n---\nbody\n",
        encoding="utf-8",
    )
    (skill_dir / ".skill_id").write_text(
        "ships/航母编队多轴反舰饱和打击",
        encoding="utf-8",
    )

    metadata = get_skill_metadata_with_resources(skill_dir)

    assert metadata["skill_id"] == "ships/航母编队多轴反舰饱和打击"
    assert metadata["description"] == "说明"
    assert metadata["tools_by_skill"] == []


def test_get_session_skills_prefers_skill_id_file(tmp_path: Path) -> None:
    builtin_dir = tmp_path / "builtin"
    builtin_dir.mkdir(parents=True, exist_ok=True)
    session_dir = tmp_path / "session"
    skill_dir = (
        session_dir / ".agents" / "skills" / make_skill_disk_path("legacy", "demo")
    )
    skill_dir.mkdir(parents=True, exist_ok=True)
    (skill_dir / "SKILL.md").write_text(
        "---\nname: 友好展示名\ndescription: 会话技能\n---\nbody\n",
        encoding="utf-8",
    )
    (skill_dir / ".skill_id").write_text("custom/demo", encoding="utf-8")

    registry = SkillRegistry(builtin_dir, registry_url="")
    session_skills = registry.get_session_skills(session_dir)

    assert [item.skill_id for item in session_skills] == ["custom/demo"]
    assert session_skills[0].display_name == "友好展示名"


def test_skill_registry_merges_multiple_source_roots(tmp_path: Path) -> None:
    source_a = tmp_path / "skills-a"
    source_b = tmp_path / "skills-b"
    _write_skill_doc(
        source_a, make_skill_disk_path("finance", "ops"), "finance/ops", "财务流程"
    )
    _write_skill_doc(
        source_b, make_skill_disk_path("legal", "review"), "legal/review", "法务流程"
    )

    registry = SkillRegistry([source_a, source_b], registry_url="")

    assert registry.names() == ["finance/ops", "legal/review"]
    metas = {meta.skill_id: meta for meta in registry.all_unique()}
    assert metas["finance/ops"].source_root == source_a.resolve()
    assert (
        metas["finance/ops"].source_dir
        == (source_a / make_skill_disk_path("finance", "ops")).resolve()
    )
    assert metas["legal/review"].source_root == source_b.resolve()
    assert (
        metas["legal/review"].source_dir
        == (source_b / make_skill_disk_path("legal", "review")).resolve()
    )


def test_skill_registry_raises_on_cross_root_alias_conflict(tmp_path: Path) -> None:
    source_a = tmp_path / "skills-a"
    source_b = tmp_path / "skills-b"
    _write_skill_doc(
        source_a, make_skill_disk_path("finance", "ops"), "finance/ops", "财务流程"
    )
    _write_skill_doc(
        source_b, make_skill_disk_path("other", "ops"), "finance/ops", "重复 skill_id"
    )

    with pytest.raises(SkillPathConflictError, match="finance/ops"):
        SkillRegistry([source_a, source_b], registry_url="")


def test_skill_registry_raises_on_same_root_alias_conflict(tmp_path: Path) -> None:
    source_root = tmp_path / "skills"
    _write_skill_doc(source_root, "alpha", "共享显示名", "A")
    _write_skill_doc(source_root, "beta", "共享显示名", "B")

    with pytest.raises(SkillPathConflictError, match="共享显示名"):
        SkillRegistry(source_root, registry_url="")
