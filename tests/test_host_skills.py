from __future__ import annotations

import io
import zipfile
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from blade_agent.host._engine_skills import EngineSkillMixin
from blade_agent.host.skills import (
    SkillPathConflictError,
    SkillRegistry,
    canonical_to_disk,
    get_skill_metadata_with_resources,
)
from tests._helpers import make_skill_disk_path


def _write_skill_doc(skills_dir: Path, dir_name: str | Path, title: str, description: str) -> None:
    skill_dir = skills_dir / dir_name
    skill_dir.mkdir(parents=True, exist_ok=True)
    (skill_dir / "SKILL.md").write_text(
        f"---\nname: {title}\ndescription: {description}\n---\nbody\n",
        encoding="utf-8",
    )


class _AutoDownloadEngine(EngineSkillMixin):
    def __init__(self, registry: Any, skill_root: Path, *, user_id: str | None = None) -> None:
        self._skill_registry = registry
        self._user_id = user_id
        self._session_manager = SimpleNamespace(
            sandbox_skill_root=lambda session_id: skill_root / session_id
        )

    def get_session(self, session_id: str) -> Any:
        del session_id
        return SimpleNamespace(user_id=self._user_id) if self._user_id else None


class _AutoDownloadRegistry:
    def __init__(self, installed: list[dict[str, object]]) -> None:
        self.installed = installed
        self.calls: list[tuple[str, Path, str | None, bool]] = []

    def list_installed_skills(self, token: str | None) -> list[dict[str, object]]:
        assert token == "token"
        return self.installed

    def resolve_skill(
        self,
        skill_name: str,
        dest_dir: Path,
        *,
        registry_token: str | None = None,
        installed_only: bool = False,
    ) -> Any:
        self.calls.append((skill_name, dest_dir, registry_token, installed_only))
        skill_dir = dest_dir / canonical_to_disk(skill_name)
        skill_dir.mkdir(parents=True, exist_ok=True)
        (skill_dir / "SKILL.md").write_text(f"# {skill_name}\n", encoding="utf-8")
        return SimpleNamespace(skill_id=skill_name)


def test_auto_download_installed_skills_downloads_small_sets_to_session_root(tmp_path: Path) -> None:
    registry = _AutoDownloadRegistry(
        [
            {"id": "org/skill-a", "name": "skill-a"},
            {"skill": {"id": "org/skill-b"}},
        ]
    )
    engine = _AutoDownloadEngine(registry, tmp_path / "workspace" / ".agents" / "skills")

    downloaded = engine.auto_download_installed_skills_for_session(
        "s1",
        registry_token="token",
    )

    assert downloaded == ["org/skill-a", "org/skill-b"]
    assert registry.calls == [
        ("org/skill-a", tmp_path / "workspace" / ".agents" / "skills" / "s1", "token", True),
        ("org/skill-b", tmp_path / "workspace" / ".agents" / "skills" / "s1", "token", True),
    ]


def test_auto_download_installed_skills_skips_five_or_more(tmp_path: Path) -> None:
    registry = _AutoDownloadRegistry(
        [{"id": f"org/skill-{i}", "name": f"skill-{i}"} for i in range(5)]
    )
    engine = _AutoDownloadEngine(registry, tmp_path / "skills")

    downloaded = engine.auto_download_installed_skills_for_session(
        "s1",
        registry_token="token",
    )

    assert downloaded == []
    assert registry.calls == []


def test_auto_download_reuses_same_user_download_across_sessions(tmp_path: Path) -> None:
    registry = _AutoDownloadRegistry([{"id": "org/skill-a"}])
    root = tmp_path / "skills"
    engine = _AutoDownloadEngine(registry, root, user_id="user-1")

    assert engine.auto_download_installed_skills_for_session(
        "s1", registry_token="token"
    ) == ["org/skill-a"]
    assert engine.auto_download_installed_skills_for_session(
        "s2", registry_token="token"
    ) == ["org/skill-a"]

    assert len(registry.calls) == 1
    copied = root / "s2" / canonical_to_disk("org/skill-a") / "SKILL.md"
    assert copied.read_text(encoding="utf-8") == "# org/skill-a\n"


def test_skill_registry_search_prefers_session_then_builtin(tmp_path: Path) -> None:
    builtin_dir = tmp_path / "builtin"
    session_dir = tmp_path / "session"
    _write_skill_doc(builtin_dir, make_skill_disk_path("builtin", "ops"), "builtin/ops", "内置运维技能")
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
    _write_skill_doc(builtin_dir, make_skill_disk_path("builtin", "ops"), "builtin/ops", "内置技能")
    registry = SkillRegistry(builtin_dir, registry_url="https://skills.example")

    existing_dir = dest_dir / canonical_to_disk("custom/ops")
    _write_skill_doc(dest_dir, existing_dir.relative_to(dest_dir), "custom/ops", "会话技能")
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
    auto_results = registry.auto_search("请帮我修复代码里的问题", session_dir=session_dir)
    skipped = registry.auto_search("你好", session_dir=session_dir)

    assert [item.skill_id for item in session_skills] == ["session/skill-b"]
    assert [item.skill_id for item in auto_results] == ["builtin/skill-a"]
    assert skipped == []


def test_skill_registry_search_passes_scenario_candidates_to_remote(
    tmp_path: Path, monkeypatch,
) -> None:
    registry = SkillRegistry(tmp_path / "builtin", registry_url="https://skills.example")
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
    assert captured["params"]["installed_only"] == "true"
    assert captured["params"]["candidates"] == ["daily/Office文档生成", "ops/debug"]


def test_skill_registry_search_without_scenario_config_skips_candidates(
    tmp_path: Path, monkeypatch,
) -> None:
    registry = SkillRegistry(tmp_path / "builtin", registry_url="https://skills.example")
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
    registry = SkillRegistry(tmp_path / "builtin", registry_url="https://skills.example")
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
    tmp_path: Path, monkeypatch,
) -> None:
    registry = SkillRegistry(tmp_path / "builtin", registry_url="https://skills.example")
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
                            "preview_urls": [{"name": "预览", "url": "https://example.com"}],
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
    tmp_path: Path, monkeypatch,
) -> None:
    registry = SkillRegistry(tmp_path / "builtin", registry_url="https://skills.example")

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


def test_get_skill_metadata_with_resources_prefers_skill_id_file(tmp_path: Path) -> None:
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
    skill_dir = session_dir / ".agents" / "skills" / make_skill_disk_path("legacy", "demo")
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
    _write_skill_doc(source_a, make_skill_disk_path("finance", "ops"), "finance/ops", "财务流程")
    _write_skill_doc(source_b, make_skill_disk_path("legal", "review"), "legal/review", "法务流程")

    registry = SkillRegistry([source_a, source_b], registry_url="")

    assert registry.names() == ["finance/ops", "legal/review"]
    metas = {meta.skill_id: meta for meta in registry.all_unique()}
    assert metas["finance/ops"].source_root == source_a.resolve()
    assert metas["finance/ops"].source_dir == (source_a / make_skill_disk_path("finance", "ops")).resolve()
    assert metas["legal/review"].source_root == source_b.resolve()
    assert metas["legal/review"].source_dir == (source_b / make_skill_disk_path("legal", "review")).resolve()


def test_skill_registry_raises_on_cross_root_alias_conflict(tmp_path: Path) -> None:
    source_a = tmp_path / "skills-a"
    source_b = tmp_path / "skills-b"
    _write_skill_doc(source_a, make_skill_disk_path("finance", "ops"), "finance/ops", "财务流程")
    _write_skill_doc(source_b, make_skill_disk_path("other", "ops"), "finance/ops", "重复 skill_id")

    with pytest.raises(SkillPathConflictError, match="finance/ops"):
        SkillRegistry([source_a, source_b], registry_url="")


def test_skill_registry_raises_on_same_root_alias_conflict(tmp_path: Path) -> None:
    source_root = tmp_path / "skills"
    _write_skill_doc(source_root, "alpha", "共享显示名", "A")
    _write_skill_doc(source_root, "beta", "共享显示名", "B")

    with pytest.raises(SkillPathConflictError, match="共享显示名"):
        SkillRegistry(source_root, registry_url="")
