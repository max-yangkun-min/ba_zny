"""daemon builtin 技能：内容指纹稳定性 + 提示词注入路径改写。"""

from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace

from blade_agent.host._engine_helpers import directory_content_fingerprint
from blade_agent.host.engine import Engine
from blade_agent.host.skills.registry import SkillMeta


def _write_builtin(root: Path, name: str, body: str) -> None:
    skill_dir = root / name
    skill_dir.mkdir(parents=True, exist_ok=True)
    (skill_dir / "SKILL.md").write_text(body, encoding="utf-8")


def test_fingerprint_stable_and_content_sensitive(tmp_path: Path) -> None:
    root = tmp_path / "builtin"
    _write_builtin(root, "mcp2cli", "hello")
    first = directory_content_fingerprint(root)
    # 重复计算稳定
    assert first == directory_content_fingerprint(root)
    # 改一个字节即变
    _write_builtin(root, "mcp2cli", "hellp")
    assert directory_content_fingerprint(root) != first


def test_fingerprint_missing_dir(tmp_path: Path) -> None:
    # 目录不存在时不抛异常，返回空目录指纹
    assert directory_content_fingerprint(tmp_path / "nope")


def test_fingerprint_excludes_top_levels(tmp_path: Path) -> None:
    """被排除的顶层技能不参与指纹：只改沙盒专用技能不应让 daemon 重铺。"""
    root = tmp_path / "builtin"
    _write_builtin(root, "mcp2cli", "hello")
    _write_builtin(root, "diagram-design", "v1")
    excluded = frozenset({"diagram-design"})
    first = directory_content_fingerprint(root, excluded_top_levels=excluded)
    # 只改被排除的技能，指纹不变
    _write_builtin(root, "diagram-design", "v2")
    assert directory_content_fingerprint(root, excluded_top_levels=excluded) == first
    # 改未被排除的技能，指纹变化
    _write_builtin(root, "mcp2cli", "hellp")
    assert directory_content_fingerprint(root, excluded_top_levels=excluded) != first


class _EngineStub:
    """只挂载 _prompt_builtin_skills_for_session 依赖的最小属性，复用真实方法。"""

    _prompt_builtin_skills_for_session = (
        Engine._prompt_builtin_skills_for_session
    )
    _builtin_skills_for_session = Engine._builtin_skills_for_session
    _daemon_blade_home = Engine._daemon_blade_home
    _session_skill_display_root = Engine._session_skill_display_root


def _make_stub(
    *, runtime_type: str, blade_home: str | None, include_browser: bool = False,
    include_diagram: bool = False,
    stored_blade_home: str | None = None,
    initial_workspace: str | None = None,
) -> _EngineStub:
    stub = _EngineStub()
    stub._builtin_skills = [
        SkillMeta(
            skill_id="mcp2cli",
            dir_name="mcp2cli",
            md_path="/root/.agents/skills/mcp2cli/SKILL.md",
            source_kind="container",
        )
    ]
    if include_browser:
        stub._builtin_skills.append(
            SkillMeta(
                skill_id="sandbox-browser",
                dir_name="sandbox-browser",
                md_path="/root/.agents/skills/sandbox-browser/SKILL.md",
                source_kind="container",
            )
        )
    if include_diagram:
        stub._builtin_skills.append(
            SkillMeta(
                skill_id="diagram-design",
                dir_name="diagram-design",
                md_path="/root/.agents/skills/diagram-design/SKILL.md",
                source_kind="container",
            )
        )
    binding = SimpleNamespace(
        runtime_type=runtime_type,
        daemon_id="dmi_x",
        blade_home=initial_workspace,
    )
    stub._session_runtime_index = SimpleNamespace(get=lambda _sid: binding)
    connection = (
        SimpleNamespace(blade_home=blade_home) if blade_home is not None else None
    )
    stub._daemon_registry = SimpleNamespace(get=lambda _did: connection)
    stub._daemon_store = SimpleNamespace(
        get_instance=lambda _did: SimpleNamespace(blade_home=stored_blade_home)
    )
    return stub


def test_sandbox_session_keeps_container_path() -> None:
    stub = _make_stub(runtime_type="sandbox", blade_home=None)
    metas = stub._prompt_builtin_skills_for_session("s1")
    assert [m.md_path for m in metas] == ["/root/.agents/skills/mcp2cli/SKILL.md"]


def test_daemon_session_rewrites_to_blade_home_path() -> None:
    stub = _make_stub(runtime_type="daemon", blade_home="/home/alice/.blade")
    metas = stub._prompt_builtin_skills_for_session("s1")
    assert [m.md_path for m in metas] == [
        "/home/alice/.blade/.agents/skills/mcp2cli/SKILL.md"
    ]
    # source_kind 仍为 container，让 prompt 原样输出该路径
    assert all(m.source_kind == "container" for m in metas)


def test_daemon_session_windows_path() -> None:
    stub = _make_stub(runtime_type="daemon", blade_home=r"C:\Users\bob\.blade")
    metas = stub._prompt_builtin_skills_for_session("s1")
    assert metas[0].md_path == r"C:\Users\bob\.blade\.agents\skills\mcp2cli\SKILL.md"


def test_daemon_paths_use_persisted_home_on_http_worker() -> None:
    stub = _make_stub(
        runtime_type="daemon",
        blade_home=None,
        stored_blade_home="/home/alice/.blade",
    )

    assert stub._prompt_builtin_skills_for_session("s1")[0].md_path == (
        "/home/alice/.blade/.agents/skills/mcp2cli/SKILL.md"
    )
    assert stub._session_skill_display_root("s1") == (
        "/home/alice/.blade/runtime/s1/skills"
    )


def test_daemon_paths_use_session_binding_without_another_database_read() -> None:
    stub = _make_stub(
        runtime_type="daemon",
        blade_home=None,
        initial_workspace="/home/alice/智能助手工作空间/s1",
    )

    def no_extra_query(_did: str) -> None:
        raise AssertionError("extra query")

    stub._daemon_store = SimpleNamespace(get_instance=no_extra_query)

    assert stub._prompt_builtin_skills_for_session("s1")[0].md_path == (
        "/home/alice/.blade/.agents/skills/mcp2cli/SKILL.md"
    )
    assert stub._session_skill_display_root("s1") == (
        "/home/alice/.blade/runtime/s1/skills"
    )


def test_daemon_offline_degrades_to_empty() -> None:
    # 拿不到 blade_home（离线）→ 返回空，不抛异常
    stub = _make_stub(runtime_type="daemon", blade_home=None)
    assert stub._prompt_builtin_skills_for_session("s1") == []
    stub_blank = _make_stub(runtime_type="daemon", blade_home="")
    assert stub_blank._prompt_builtin_skills_for_session("s1") == []
    assert stub._session_skill_display_root("s1") == ""


def test_daemon_session_drops_browser_skill() -> None:
    """sandbox-browser（browserd 镜像 + chrome-cli）依赖 Docker 沙盒，daemon 运行时
    没有 browserd（session_browser._browserd_base 对 daemon 会话直接 404）——列出来
    只会让智能体把网页任务派给一个打不通的工具，daemon 会话不该看到它。"""
    stub = _make_stub(
        runtime_type="daemon", blade_home="/home/alice/.blade", include_browser=True
    )
    metas = stub._prompt_builtin_skills_for_session("s1")
    assert [m.dir_name for m in metas] == ["mcp2cli"]


def test_sandbox_session_keeps_browser_skill() -> None:
    stub = _make_stub(
        runtime_type="sandbox", blade_home=None, include_browser=True
    )
    metas = stub._prompt_builtin_skills_for_session("s1")
    assert {m.dir_name for m in metas} == {"mcp2cli", "sandbox-browser"}


def test_daemon_session_drops_diagram_skill() -> None:
    """diagram-design 依赖沙盒的 /root/.agents 挂载、python3 脚本与 chrome 命令，
    daemon 运行时（尤其 Windows daemon）这些都不具备——列出来只会让智能体加载后
    在必做的校验或 onboarding 上失败，daemon 会话不该看到它。"""
    stub = _make_stub(
        runtime_type="daemon", blade_home="/home/alice/.blade", include_diagram=True
    )
    metas = stub._prompt_builtin_skills_for_session("s1")
    assert [m.dir_name for m in metas] == ["mcp2cli"]


def test_sandbox_session_keeps_diagram_skill() -> None:
    stub = _make_stub(
        runtime_type="sandbox", blade_home=None, include_diagram=True
    )
    metas = stub._prompt_builtin_skills_for_session("s1")
    assert {m.dir_name for m in metas} == {"mcp2cli", "diagram-design"}
