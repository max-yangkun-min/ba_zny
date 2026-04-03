import json
from pathlib import Path

from blade_agent.core.engine import _build_local_skills_prompt
from blade_agent.core.executor.tools import make_skill_search_tools
from blade_agent.core.skill_registry import (
    SkillMeta,
    SkillRegistry,
    canonical_to_disk,
    disk_to_canonical,
)


def _register_skill(registry: SkillRegistry, meta: SkillMeta) -> None:
    registry._skills[meta.skill_id] = meta
    registry._skills[meta.name] = meta
    registry._skills[meta.dir_name] = meta


def _write_skill_doc(skills_dir: Path, dir_name: str, title: str, description: str) -> None:
    skill_dir = skills_dir / dir_name
    skill_dir.mkdir(parents=True, exist_ok=True)
    (skill_dir / "SKILL.md").write_text(
        f"---\nname: {title}\ndescription: {description}\n---\nbody\n",
        encoding="utf-8",
    )


def test_canonical_disk_conversion() -> None:
    assert canonical_to_disk("ships/航母编队") == "ships____航母编队"
    assert disk_to_canonical("ships____航母编队") == "ships/航母编队"
    assert canonical_to_disk("my-skill") == "my-skill"
    assert disk_to_canonical("foo__bar") == "foo__bar"


def test_resolve_name_hits_canonical_frontmatter_and_dir_name() -> None:
    registry = SkillRegistry()
    meta = SkillMeta(
        skill_id="ships/航母编队",
        name="航母编队",
        dir_name="ships____航母编队",
        description="测试技能",
        md_path="/tmp/ships____航母编队/SKILL.md",
    )
    _register_skill(registry, meta)

    assert registry._resolve_name("ships/航母编队") == "ships/航母编队"
    assert registry._resolve_name("航母编队") == "航母编队"
    assert registry._resolve_name("ships____航母编队") == "ships____航母编队"


def test_build_local_skills_prompt_uses_canonical_id_and_disk_path(tmp_path) -> None:
    session_dir = tmp_path / "session"
    skills_dir = session_dir / ".agent" / "skills"
    _write_skill_doc(skills_dir, "builtin____skill-registry", "builtin/skill-registry", "内置技能")
    _write_skill_doc(skills_dir, "ships____航母编队", "ships/航母编队", "舰队技能")

    prompt = _build_local_skills_prompt(session_dir)

    assert '<skill id="builtin/skill-registry" path=".agent/skills/builtin____skill-registry/">' in prompt
    assert '<skill id="ships/航母编队" path=".agent/skills/ships____航母编队/">' in prompt


def test_get_skill_content_not_found_includes_available_skills() -> None:
    registry = SkillRegistry()
    meta = SkillMeta(
        skill_id="ships/航母编队",
        name="航母编队",
        dir_name="ships____航母编队",
        description="测试技能",
        md_path="/tmp/ships____航母编队/SKILL.md",
    )
    _register_skill(registry, meta)
    _, impls = make_skill_search_tools(registry)

    result = json.loads(
        __import__("asyncio").run(impls["GetSkillContent"]({"skill_name": "missing"}, []))
    )

    assert result["error"] == "Skill 'missing' not found"
    assert result["available_skills"] == ["ships/航母编队"]


def test_get_skill_content_reads_session_local_skill(tmp_path) -> None:
    session_root = tmp_path / "session"
    skills_dir = session_root / ".agent" / "skills"
    _write_skill_doc(skills_dir, "custom____ops", "custom/ops", "会话技能")
    registry = SkillRegistry()
    _, impls = make_skill_search_tools(registry, session_root)

    result = json.loads(
        __import__("asyncio").run(impls["GetSkillContent"]({"skill_name": "custom/ops"}, []))
    )

    assert result["skill_id"] == "custom/ops"
    assert result["title"] == "custom/ops"
    assert result["description"] == "会话技能"
    assert "body" in result["content"]


def test_search_skills_includes_session_local_skill(tmp_path) -> None:
    session_root = tmp_path / "session"
    skills_dir = session_root / ".agent" / "skills"
    _write_skill_doc(skills_dir, "custom____ops", "custom/ops", "会话技能")
    registry = SkillRegistry()
    _, impls = make_skill_search_tools(registry, session_root)

    result = json.loads(
        __import__("asyncio").run(impls["SearchSkills"]({"query": "会话技能"}, []))
    )

    assert {
        "skill_id": "custom/ops",
        "title": "custom/ops",
        "description": "会话技能",
    } in result
