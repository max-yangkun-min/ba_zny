from __future__ import annotations

import io
import sys
import zipfile
from pathlib import Path
from typing import Any

import pytest

from blade_agent.host.skills import SkillRegistry
from blade_agent.host.skills.loader import find_tools_py, load_langchain_tools
from tests._helpers import make_skill_disk_path


def _write_skill(source_root: Path, org: str, skill: str, description: str = "测试技能") -> Path:
    skill_dir = source_root / make_skill_disk_path(org, skill)
    skill_dir.mkdir(parents=True, exist_ok=True)
    (skill_dir / "SKILL.md").write_text(
        f"---\nname: {org}/{skill}\ndescription: {description}\n---\nbody\n",
        encoding="utf-8",
    )
    return skill_dir


def _write_common(source_root: Path, org: str, filename: str, content: str) -> Path:
    common_dir = source_root / org / "_common"
    common_dir.mkdir(parents=True, exist_ok=True)
    target = common_dir / filename
    target.write_text(content, encoding="utf-8")
    return target


def _clear_common_modules() -> None:
    for module_name in [key for key in sys.modules if key.startswith("_common")]:
        del sys.modules[module_name]


def test_local_source_resolve_copies_org_common_once(
    tmp_path: Path,
    monkeypatch,
) -> None:
    source_root = tmp_path / "source"
    skill_root = tmp_path / "session" / ".agents" / "skills"
    _write_common(source_root, "orgA", "utils.py", "VALUE = 'shared'\n")
    _write_skill(source_root, "orgA", "skill_a", "技能 A")
    _write_skill(source_root, "orgA", "skill_b", "技能 B")

    import blade_agent.host.skills.registry as registry_module

    common_copy_count = 0
    real_copytree = registry_module.shutil.copytree

    def counting_copytree(src: str | Path, dst: str | Path, *args: Any, **kwargs: Any):
        nonlocal common_copy_count
        if Path(src).name == "_common":
            common_copy_count += 1
        return real_copytree(src, dst, *args, **kwargs)

    monkeypatch.setattr(registry_module.shutil, "copytree", counting_copytree)

    registry = SkillRegistry(source_root, registry_url="")
    resolved_a = registry.resolve_skill("orgA/skill_a", skill_root)
    resolved_b = registry.resolve_skill("orgA/skill_b", skill_root)

    assert resolved_a is not None
    assert resolved_b is not None
    assert (skill_root / "orgA" / "_common" / "utils.py").read_text(encoding="utf-8") == (
        "VALUE = 'shared'\n"
    )
    assert (skill_root / make_skill_disk_path("orgA", "skill_a") / "SKILL.md").is_file()
    assert (skill_root / make_skill_disk_path("orgA", "skill_b") / "SKILL.md").is_file()
    assert common_copy_count == 1


def test_multiple_org_common_directories_do_not_overlap(tmp_path: Path) -> None:
    source_root = tmp_path / "source"
    skill_root = tmp_path / "session" / ".agents" / "skills"
    _write_common(source_root, "orgA", "marker.py", 'VALUE = "A"\n')
    _write_common(source_root, "orgB", "marker.py", 'VALUE = "B"\n')
    _write_skill(source_root, "orgA", "skill_a")
    _write_skill(source_root, "orgB", "skill_b")

    registry = SkillRegistry(source_root, registry_url="")

    assert registry.resolve_skill("orgA/skill_a", skill_root) is not None
    assert registry.resolve_skill("orgB/skill_b", skill_root) is not None
    assert (skill_root / "orgA" / "_common" / "marker.py").read_text(encoding="utf-8") == (
        'VALUE = "A"\n'
    )
    assert (skill_root / "orgB" / "_common" / "marker.py").read_text(encoding="utf-8") == (
        'VALUE = "B"\n'
    )


def test_download_skill_extracts_new_zip_format_with_common(
    tmp_path: Path,
    monkeypatch,
) -> None:
    cache_root = tmp_path / "downloaded"
    source_root = tmp_path / "empty-source"
    source_root.mkdir()
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as zf:
        zf.writestr("_common/utils.py", "VALUE = 'zip-common'\n")
        zf.writestr(
            "zip_skill/SKILL.md",
            "---\nname: orgZ/zip_skill\ndescription: zip 技能\n---\nbody\n",
        )
        zf.writestr("other_skill/SKILL.md", "---\nname: orgZ/other_skill\n---\n")

    class FakeResponse:
        content = buffer.getvalue()
        headers: dict[str, str] = {}

        def raise_for_status(self) -> None:
            return None

    def fake_httpx_get(url: str, *args: Any, **kwargs: Any) -> FakeResponse:
        del args, kwargs
        assert url.endswith("/api/skills/orgZ/zip_skill/download")
        return FakeResponse()

    monkeypatch.setattr("blade_agent.host.skills.registry.httpx.get", fake_httpx_get)

    registry = SkillRegistry(source_root, registry_url="https://skills.example")
    meta = registry.download_skill("orgZ/zip_skill", cache_root)

    assert meta is not None
    assert meta.skill_id == "orgZ/zip_skill"
    assert (cache_root / "orgZ" / "_common" / "utils.py").read_text(encoding="utf-8") == (
        "VALUE = 'zip-common'\n"
    )
    assert (cache_root / make_skill_disk_path("orgZ", "zip_skill") / "SKILL.md").is_file()
    assert not (cache_root / make_skill_disk_path("orgZ", "other_skill")).exists()


def test_download_skill_does_not_fall_back_from_full_id_to_short_name(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    source_root = tmp_path / "empty-source"
    source_root.mkdir()
    requested_urls: list[str] = []

    class MissingResponse:
        def raise_for_status(self) -> None:
            raise RuntimeError("Skill not found")

    def fake_httpx_get(url: str, *args: Any, **kwargs: Any) -> MissingResponse:
        del args, kwargs
        requested_urls.append(url)
        return MissingResponse()

    monkeypatch.setattr("blade_agent.host.skills.registry.httpx.get", fake_httpx_get)
    registry = SkillRegistry(source_root, registry_url="https://skills.example")

    assert registry.download_skill("orgZ/zip_skill", tmp_path / "downloaded") is None

    assert requested_urls == [
        "https://skills.example/api/skills/orgZ/zip_skill/download"
    ]


def test_common_python_imports_are_isolated_between_orgs(tmp_path: Path) -> None:
    skill_root = tmp_path / "skills"
    _write_common(skill_root, "orgA", "marker.py", 'VALUE = "A"\n')
    _write_common(skill_root, "orgB", "marker.py", 'VALUE = "B"\n')
    skill_a = _write_skill(skill_root, "orgA", "skill_a")
    skill_b = _write_skill(skill_root, "orgB", "skill_b")
    tools_py = (
        "from langchain_core.tools import tool\n"
        "from _common.marker import VALUE\n\n"
        '@tool("read_marker")\n'
        "def read_marker() -> str:\n"
        '    """Return the org marker."""\n'
        "    return VALUE\n"
    )
    (skill_a / "tools.py").write_text(tools_py, encoding="utf-8")
    (skill_b / "tools.py").write_text(tools_py, encoding="utf-8")

    _clear_common_modules()
    try:
        tool_a = next(
            tool for tool in load_langchain_tools(skill_a / "tools.py", skill_a.name)
            if tool.name == "read_marker"
        )
        assert tool_a.invoke({}) == "A"
        assert "_common.marker" not in sys.modules

        tool_b = next(
            tool for tool in load_langchain_tools(skill_b / "tools.py", skill_b.name)
            if tool.name == "read_marker"
        )
        assert tool_b.invoke({}) == "B"
        assert "_common.marker" not in sys.modules
    finally:
        _clear_common_modules()


def test_package_style_tools_entry_is_supported(tmp_path: Path) -> None:
    skill_root = tmp_path / "skills"
    skill = _write_skill(skill_root, "orgA", "package_tool_skill")
    tools_pkg = skill / "tools"
    tools_pkg.mkdir()
    (tools_pkg / "__init__.py").write_text(
        "from .basic import package_echo\n",
        encoding="utf-8",
    )
    (tools_pkg / "basic.py").write_text(
        "from langchain_core.tools import tool\n\n"
        '@tool("package_echo")\n'
        "def package_echo() -> str:\n"
        '    """Return a value from a package-style tool module."""\n'
        '    return "ok"\n',
        encoding="utf-8",
    )

    tools_entry = find_tools_py([skill_root / "orgA"], "package_tool_skill")

    assert tools_entry == tools_pkg / "__init__.py"
    tool = next(
        item for item in load_langchain_tools(tools_entry, skill.name)
        if item.name == "package_echo"
    )
    assert tool.invoke({}) == "ok"
