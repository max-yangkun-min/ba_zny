from pathlib import Path

from blade_agent.host.solutions.manifest import load_manifest, load_role_manifest


SOLUTION_ROOT = (
    Path(__file__).parents[1]
    / "builtin"
    / "skills"
    / "connect-blade-agent-frontend"
    / "assets"
    / "resume-assistant-solution"
)


def test_resume_assistant_solution_asset_is_loadable() -> None:
    manifest = load_manifest(SOLUTION_ROOT)
    assert manifest.id == "resume-assistant"
    assert [role.id for role in manifest.roles] == ["resume-writer"]

    role = load_role_manifest(SOLUTION_ROOT / "roles" / "resume-writer")
    assert role.local_skills == ("resume-writing",)
    assert (SOLUTION_ROOT / "roles" / "resume-writer" / "AGENTS.md.j2").is_file()
    assert (SOLUTION_ROOT / "skills" / "resume-writing" / "SKILL.md").is_file()
