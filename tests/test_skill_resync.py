from __future__ import annotations

from pathlib import Path

import pytest

import blade_agent.host._engine_helpers as engine_helpers
from blade_agent.host import Engine, EngineConfig
from blade_agent.host.sessions import TemplateId
from tests._helpers import make_skill_disk_path


def _write_skill_doc(
    skills_dir: Path,
    dir_name: str | Path,
    title: str,
    description: str,
    *,
    body: str = "body\n",
) -> Path:
    skill_dir = skills_dir / dir_name
    skill_dir.mkdir(parents=True, exist_ok=True)
    (skill_dir / "SKILL.md").write_text(
        f"---\nname: {title}\ndescription: {description}\n---\n{body}",
        encoding="utf-8",
    )
    return skill_dir


def _make_engine(
    tmp_path: Path,
    *,
    source_paths: list[Path] | tuple[Path, ...],
    builtin_root: Path | None,
    monkeypatch: pytest.MonkeyPatch,
) -> Engine:
    monkeypatch.setattr(engine_helpers, "resolve_builtin_skills_dir", lambda: builtin_root)
    return Engine(
        skill_source_paths=source_paths,
        workspace_path=tmp_path / "workspace",
        config=EngineConfig(
            model="test-model",
            api_key="test-key",
            base_url="http://example.com",
        ),
        download_cache_path=source_paths[0] if source_paths else None,
    )


def test_resync_session_skills_happy_path_refreshes_latest_source(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    source_root = tmp_path / "skills"
    skill_dir = _write_skill_doc(
        source_root,
        make_skill_disk_path("finance", "close"),
        "finance/close",
        "旧版说明",
    )
    engine = _make_engine(tmp_path, source_paths=[source_root], builtin_root=None, monkeypatch=monkeypatch)

    session_id = engine.create_session("demo", template_id=TemplateId.SHIP_ATTACK)
    skill_root = engine.session_manager.skill_root(session_id)
    target_skill = skill_root / make_skill_disk_path("finance", "close")
    assert "旧版说明" in (target_skill / "SKILL.md").read_text(encoding="utf-8")

    (skill_dir / "SKILL.md").write_text(
        "---\nname: finance/close\ndescription: 新版说明\n---\nupdated\n",
        encoding="utf-8",
    )
    (skill_dir / "notes.txt").write_text("fresh", encoding="utf-8")

    result = engine.resync_session_skills(session_id)

    assert result == {"copied": 1, "removed": 1, "preserved": 0}
    assert "新版说明" in (target_skill / "SKILL.md").read_text(encoding="utf-8")
    assert (target_skill / "notes.txt").read_text(encoding="utf-8") == "fresh"


def test_resync_session_skills_preserves_non_manifest_directories(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    source_root = tmp_path / "skills"
    skill_dir = _write_skill_doc(
        source_root,
        make_skill_disk_path("finance", "close"),
        "finance/close",
        "源技能",
    )
    engine = _make_engine(tmp_path, source_paths=[source_root], builtin_root=None, monkeypatch=monkeypatch)

    session_id = engine.create_session("demo", template_id=TemplateId.SHIP_ATTACK)
    skill_root = engine.session_manager.skill_root(session_id)
    partner_dir = skill_root / make_skill_disk_path("partner", "bundle")
    _write_skill_doc(skill_root, make_skill_disk_path("partner", "bundle"), "partner/bundle", "合作方技能")

    (skill_dir / "SKILL.md").write_text(
        "---\nname: finance/close\ndescription: 源技能已更新\n---\nbody\n",
        encoding="utf-8",
    )

    result = engine.resync_session_skills(session_id)

    assert result == {"copied": 1, "removed": 1, "preserved": 1}
    assert (partner_dir / "SKILL.md").is_file()
    assert "源技能已更新" in (skill_root / make_skill_disk_path("finance", "close") / "SKILL.md").read_text(
        encoding="utf-8"
    )


def test_resync_session_skills_preserves_builtin_skills(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    builtin_root = tmp_path / "builtin"
    _write_skill_doc(builtin_root, make_skill_disk_path("builtin", "ops"), "builtin/ops", "内置技能")
    source_root = tmp_path / "skills"
    skill_dir = _write_skill_doc(
        source_root,
        make_skill_disk_path("finance", "close"),
        "finance/close",
        "源技能",
    )
    engine = _make_engine(
        tmp_path,
        source_paths=[source_root],
        builtin_root=builtin_root,
        monkeypatch=monkeypatch,
    )

    session_id = engine.create_session("demo", template_id=TemplateId.SHIP_ATTACK)
    skill_root = engine.session_manager.skill_root(session_id)

    (skill_dir / "SKILL.md").write_text(
        "---\nname: finance/close\ndescription: 源技能已更新\n---\nbody\n",
        encoding="utf-8",
    )

    result = engine.resync_session_skills(session_id)

    # builtin skills are now deployed to global agent home, not session skill root,
    # so preserved=0 (no builtin in session dir to preserve)
    assert result == {"copied": 1, "removed": 1, "preserved": 0}
    assert (skill_root / make_skill_disk_path("finance", "close") / "SKILL.md").is_file()


def test_resync_session_skills_keeps_old_state_when_copy_fails(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    source_root = tmp_path / "skills"
    skill_dir = _write_skill_doc(
        source_root,
        make_skill_disk_path("finance", "close"),
        "finance/close",
        "旧版说明",
    )
    engine = _make_engine(tmp_path, source_paths=[source_root], builtin_root=None, monkeypatch=monkeypatch)

    session_id = engine.create_session("demo", template_id=TemplateId.SHIP_ATTACK)
    skill_root = engine.session_manager.skill_root(session_id)
    target_skill = skill_root / make_skill_disk_path("finance", "close")
    original_content = (target_skill / "SKILL.md").read_text(encoding="utf-8")
    (skill_dir / "SKILL.md").write_text(
        "---\nname: finance/close\ndescription: 新版说明\n---\nupdated\n",
        encoding="utf-8",
    )

    real_copytree = engine_helpers.shutil.copytree

    def fake_copytree(src: str | Path, dst: str | Path, *args, **kwargs):
        if Path(src).resolve() == skill_dir.resolve():
            raise RuntimeError("copy failed")
        return real_copytree(src, dst, *args, **kwargs)

    monkeypatch.setattr(engine_helpers.shutil, "copytree", fake_copytree)

    with pytest.raises(RuntimeError, match="copy failed"):
        engine.resync_session_skills(session_id)

    assert (target_skill / "SKILL.md").read_text(encoding="utf-8") == original_content
    assert not skill_root.with_name(f"{skill_root.name}.new").exists()
    assert not skill_root.with_name(f"{skill_root.name}.old").exists()


def test_resync_session_skills_returns_noop_when_no_source_paths(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    engine = _make_engine(tmp_path, source_paths=[], builtin_root=None, monkeypatch=monkeypatch)

    session_id = engine.create_session("demo", template_id=TemplateId.SHIP_ATTACK)

    assert engine.resync_session_skills(session_id) == {
        "copied": 0,
        "removed": 0,
        "preserved": 0,
    }
