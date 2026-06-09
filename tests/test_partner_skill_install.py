from __future__ import annotations

from pathlib import Path

from fastapi.testclient import TestClient

from blade_agent.host.skills import (
    PartnerSkillInstallRequest,
    PartnerSkillValidationError,
    SkillRegistry,
    install_partner_skill,
)
from blade_agent.server.app import create_app
from blade_agent.server.deps import get_engine, get_user_db
from auth_test_utils import get_current_auth_harness
from tests._helpers import make_skill_disk_path


def _auth(
    auth_harness_or_user_id="u1",
    user_id: str | None = None,
    username: str = "tester",
) -> dict[str, str]:
    if hasattr(auth_harness_or_user_id, "issue_token"):
        harness = auth_harness_or_user_id
        resolved_user_id = user_id or "u1"
        resolved_username = username
    else:
        harness = get_current_auth_harness()
        resolved_user_id = str(auth_harness_or_user_id)
        resolved_username = user_id or username
    token = harness.issue_token(sub=resolved_user_id, preferred_username=resolved_username)
    return {"Authorization": f"Bearer {token}"}


def _make_client(tmp_path: Path) -> TestClient:
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir(exist_ok=True)
    skills.mkdir(exist_ok=True)
    app = create_app(workspace=workspace, skills_path=skills)
    return TestClient(app)


def _create_user(*, username: str = "tester") -> tuple[str, str]:
    user = get_user_db().ensure_casdoor_user(username, username)
    return user.id, user.username


def _request(
    *,
    name: str = "partner/demo",
    files: list[dict[str, str]] | None = None,
) -> PartnerSkillInstallRequest:
    return PartnerSkillInstallRequest(
        name=name,
        files=files
        or [
            {
                "path": "SKILL.md",
                "content": "---\nname: partner/demo\ndescription: 演示技能\n---\nbody\n",
            }
        ],
    )


def test_install_partner_skill_rejects_invalid_name(tmp_path: Path) -> None:
    session_workspace = tmp_path / "session"
    session_workspace.mkdir()

    try:
        install_partner_skill(
            session_workspace,
            _request(name="partner-demo"),
        )
    except PartnerSkillValidationError as exc:
        assert str(exc) == "Skill name must match ^[a-z0-9-]+/[a-z0-9-]+$"
    else:
        raise AssertionError("expected PartnerSkillValidationError")


def test_install_partner_skill_rejects_missing_skill_md(tmp_path: Path) -> None:
    session_workspace = tmp_path / "session"
    session_workspace.mkdir()

    try:
        install_partner_skill(
            session_workspace,
            _request(files=[{"path": "tools.py", "content": "print('hi')\n"}]),
        )
    except PartnerSkillValidationError as exc:
        assert str(exc) == "Skill files must include SKILL.md"
    else:
        raise AssertionError("expected PartnerSkillValidationError")


def test_install_partner_skill_rejects_parent_traversal(tmp_path: Path) -> None:
    session_workspace = tmp_path / "session"
    session_workspace.mkdir()

    try:
        install_partner_skill(
            session_workspace,
            _request(
                files=[
                    {
                        "path": "SKILL.md",
                        "content": "---\nname: partner/demo\n---\nbody\n",
                    },
                    {"path": "../escape.txt", "content": "nope\n"},
                ]
            ),
        )
    except PartnerSkillValidationError as exc:
        assert str(exc) == "Skill file path cannot contain '..'"
    else:
        raise AssertionError("expected PartnerSkillValidationError")


def test_install_partner_skill_rejects_absolute_path(tmp_path: Path) -> None:
    session_workspace = tmp_path / "session"
    session_workspace.mkdir()

    try:
        install_partner_skill(
            session_workspace,
            _request(
                files=[
                    {
                        "path": "SKILL.md",
                        "content": "---\nname: partner/demo\n---\nbody\n",
                    },
                    {"path": "/tmp/escape.txt", "content": "nope\n"},
                ]
            ),
        )
    except PartnerSkillValidationError as exc:
        assert str(exc) == "Skill file path must be relative"
    else:
        raise AssertionError("expected PartnerSkillValidationError")


def test_install_partner_skill_writes_files_and_overwrites_idempotently(tmp_path: Path) -> None:
    session_workspace = tmp_path / "session"
    session_workspace.mkdir()

    first = install_partner_skill(
        session_workspace,
        _request(
            files=[
                {
                    "path": "SKILL.md",
                    "content": "---\nname: partner/demo\ndescription: 第一版\n---\nbody\n",
                },
                {"path": "scripts/run.py", "content": "print('v1')\n"},
            ]
        ),
    )

    skill_dir = session_workspace / ".agents" / "skills" / make_skill_disk_path("partner", "demo")
    assert first.overwritten is False
    assert first.file_count == 2
    assert first.skill_dir == str(skill_dir.resolve())
    assert (skill_dir / "SKILL.md").read_text(encoding="utf-8").startswith("---\nname: partner/demo")
    assert (skill_dir / "scripts" / "run.py").read_text(encoding="utf-8") == "print('v1')\n"

    second = install_partner_skill(
        session_workspace,
        _request(
            files=[
                {
                    "path": "SKILL.md",
                    "content": "---\nname: partner/demo\ndescription: 第二版\n---\nbody2\n",
                },
                {"path": "tools.py", "content": "def main():\n    return 'v2'\n"},
            ]
        ),
    )

    assert second.overwritten is True
    assert second.file_count == 2
    assert not (skill_dir / "scripts" / "run.py").exists()
    assert (skill_dir / "tools.py").read_text(encoding="utf-8") == "def main():\n    return 'v2'\n"
    assert "第二版" in (skill_dir / "SKILL.md").read_text(encoding="utf-8")


def test_install_partner_skill_preserves_existing_on_mid_write_failure(tmp_path: Path) -> None:
    """路径冲突（a 与 a/b.txt）会触发中途写失败；既有 skill 目录必须完整保留。"""
    session_workspace = tmp_path / "session"
    session_workspace.mkdir()

    install_partner_skill(
        session_workspace,
        _request(
            files=[
                {"path": "SKILL.md", "content": "# v1\n"},
                {"path": "keep.txt", "content": "original\n"},
            ]
        ),
    )

    skill_dir = session_workspace / ".agents" / "skills" / make_skill_disk_path("partner", "demo")
    assert (skill_dir / "keep.txt").read_text(encoding="utf-8") == "original\n"

    # 下一次 install 内部冲突（先写 a，再想写 a/b.txt）
    try:
        install_partner_skill(
            session_workspace,
            _request(
                files=[
                    {"path": "SKILL.md", "content": "# v2\n"},
                    {"path": "a", "content": "file\n"},
                    {"path": "a/b.txt", "content": "nested\n"},
                ]
            ),
        )
    except PartnerSkillValidationError:
        pass
    else:
        raise AssertionError("expected PartnerSkillValidationError for path conflict")

    # 既有 skill 必须完好无损
    assert (skill_dir / "SKILL.md").read_text(encoding="utf-8") == "# v1\n"
    assert (skill_dir / "keep.txt").read_text(encoding="utf-8") == "original\n"
    # 临时 staging 目录也不应残留
    staging_candidates = list(
        (session_workspace / ".agents" / "skills" / "partner").glob(".demo.incoming*")
    )
    assert staging_candidates == []


def test_install_partner_skill_is_discoverable_via_get_session_skills(tmp_path: Path) -> None:
    builtin_dir = tmp_path / "builtin"
    builtin_dir.mkdir()
    session_workspace = tmp_path / "session"
    session_workspace.mkdir()
    registry = SkillRegistry(builtin_dir, registry_url="")

    install_partner_skill(
        session_workspace,
        _request(
            files=[
                {
                    "path": "SKILL.md",
                    "content": "---\nname: 合作伙伴演示\ndescription: 合作伙伴技能\n---\nbody\n",
                }
            ]
        ),
    )

    session_skills = registry.get_session_skills(session_workspace)

    assert [item.skill_id for item in session_skills] == ["partner/demo"]
    assert session_skills[0].display_name == "合作伙伴演示"


def test_install_skill_api_returns_422_for_invalid_name(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    engine = get_engine()
    user_id, username = _create_user()
    session_id = engine.create_session("partner install", user_id=user_id)

    response = client.post(
        f"/api/sessions/{session_id}/skills/install",
        headers=_auth(user_id, username),
        json={
            "name": "invalid-name",
            "files": [{"path": "SKILL.md", "content": "---\nname: bad\n---\nbody\n"}],
        },
    )

    assert response.status_code == 422
    assert response.json()["detail"] == "Skill name must match ^[a-z0-9-]+/[a-z0-9-]+$"


def test_install_skill_api_writes_files_and_persists_tool_bridge(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    engine = get_engine()
    user_id, username = _create_user()
    session_id = engine.create_session("partner install", user_id=user_id)
    sandbox = engine.get_session_sandbox(session_id)

    response = client.post(
        f"/api/sessions/{session_id}/skills/install",
        headers=_auth(user_id, username),
        json={
            "name": "partner/demo",
            "files": [
                {
                    "path": "SKILL.md",
                    "content": "---\nname: partner/demo\ndescription: 来自 API\n---\nbody\n",
                },
                {"path": "tools.py", "content": "def main():\n    return 'ok'\n"},
            ],
        },
    )

    assert response.status_code == 200
    assert response.json() == {
        "name": "partner/demo",
        "skill_dir": str(
            (sandbox / ".agents" / "skills" / make_skill_disk_path("partner", "demo")).resolve()
        ),
        "file_count": 2,
        "overwritten": False,
    }
    assert (
        sandbox / ".agents" / "skills" / make_skill_disk_path("partner", "demo") / "tools.py"
    ).read_text(encoding="utf-8") == "def main():\n    return 'ok'\n"

    session_skills = engine.skill_registry.get_session_skills(sandbox)
    assert "partner/demo" in [item.skill_id for item in session_skills]

    messages = engine.get_messages(session_id)
    assert len(messages) == 1
    assert messages[0]["role"] == "assistant"
    tool_bridge_blocks = [block for block in messages[0]["blocks"] if block["type"] == "tool_bridge"]
    assert len(tool_bridge_blocks) == 1
    assert tool_bridge_blocks[0]["type"] == "tool_bridge"
    assert tool_bridge_blocks[0]["tool_call_id"] is None
    assert tool_bridge_blocks[0]["content"] == {
        "action": "installSkill",
        "payload": {"name": "partner/demo", "file_count": 2},
    }
