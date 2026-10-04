"""Tests for SkillRegistry.build_skill_tree()."""

import tempfile
from pathlib import Path

from blade_agent.host.skills import SkillRegistry


def _make_skill(skills_dir: Path, name: str, body: str) -> None:
    """Create a minimal SKILL.md in skills_dir/name/SKILL.md."""
    d = skills_dir / name
    d.mkdir(parents=True, exist_ok=True)
    (d / "SKILL.md").write_text(
        f"---\nname: {name}\ndescription: test\n---\n{body}",
        encoding="utf-8",
    )


def _hub_registry(fixtures: Path) -> SkillRegistry:
    """Model Hub content responses without local source discovery."""
    registry = SkillRegistry(registry_url="https://hub.example")
    def fetch(name, **kwargs):
        path = fixtures / name / "SKILL.md"
        return path.read_text(encoding="utf-8") if path.is_file() else None
    registry.fetch_remote_content = fetch
    return registry


def test_no_references():
    with tempfile.TemporaryDirectory() as tmp:
        skills_dir = Path(tmp)
        _make_skill(skills_dir, "叶子技能", "这是一个没有引用的技能。")
        reg = _hub_registry(skills_dir)
        assert reg.build_skill_tree("叶子技能") is None


def test_single_level():
    with tempfile.TemporaryDirectory() as tmp:
        skills_dir = Path(tmp)
        _make_skill(skills_dir, "根", "步骤：[[A]]、[[B]]、[[C]]")
        _make_skill(skills_dir, "A", "叶子A")
        _make_skill(skills_dir, "B", "叶子B")
        _make_skill(skills_dir, "C", "叶子C")
        reg = _hub_registry(skills_dir)
        tree = reg.build_skill_tree("根")
        assert tree == "1 A\n2 B\n3 C"


def test_multi_level():
    with tempfile.TemporaryDirectory() as tmp:
        skills_dir = Path(tmp)
        _make_skill(skills_dir, "根", "[[中间A]]和[[中间B]]")
        _make_skill(skills_dir, "中间A", "包含[[叶1]]和[[叶2]]")
        _make_skill(skills_dir, "中间B", "包含[[叶3]]")
        _make_skill(skills_dir, "叶1", "无引用")
        _make_skill(skills_dir, "叶2", "无引用")
        _make_skill(skills_dir, "叶3", "无引用")
        reg = _hub_registry(skills_dir)
        tree = reg.build_skill_tree("根")
        expected = "\n".join(
            [
                "1 中间A",
                "1.1 叶1",
                "1.2 叶2",
                "2 中间B",
                "2.1 叶3",
            ]
        )
        assert tree == expected


def test_cycle_detection():
    with tempfile.TemporaryDirectory() as tmp:
        skills_dir = Path(tmp)
        _make_skill(skills_dir, "A", "引用[[B]]")
        _make_skill(skills_dir, "B", "引用[[A]]和[[C]]")
        _make_skill(skills_dir, "C", "叶子")
        reg = _hub_registry(skills_dir)
        tree = reg.build_skill_tree("A")
        # A -> B -> [A (cycle via ancestors), C]
        # root refs=[B], ancestors={}
        # B expanded, ancestors={B}, B refs=[A, C]
        # A expanded, ancestors={B,A}, A refs=[B], B in ancestors -> cycle
        lines = tree.split("\n")
        assert lines[0] == "1 B"
        assert lines[1] == "1.1 A"
        assert "(循环引用)" in lines[2]  # A refs B, B is ancestor
        assert lines[3] == "1.2 C"


def test_dedup_same_parent():
    """Same skill referenced twice under the same parent should appear once."""
    with tempfile.TemporaryDirectory() as tmp:
        skills_dir = Path(tmp)
        _make_skill(skills_dir, "根", "[[X]]然后又[[X]]和[[Y]]")
        _make_skill(skills_dir, "X", "叶子")
        _make_skill(skills_dir, "Y", "叶子")
        reg = _hub_registry(skills_dir)
        tree = reg.build_skill_tree("根")
        assert tree == "1 X\n2 Y"


def test_global_dedup_across_branches():
    """A skill already expanded in one branch shows '(已展开)' in another."""
    with tempfile.TemporaryDirectory() as tmp:
        skills_dir = Path(tmp)
        _make_skill(skills_dir, "根", "[[分支A]]和[[分支B]]")
        _make_skill(skills_dir, "分支A", "包含[[共享]]")
        _make_skill(skills_dir, "分支B", "也包含[[共享]]")
        _make_skill(skills_dir, "共享", "包含[[叶]]")
        _make_skill(skills_dir, "叶", "无引用")
        reg = _hub_registry(skills_dir)
        tree = reg.build_skill_tree("根")
        expected = "\n".join(
            [
                "1 分支A",
                "1.1 共享",
                "1.1.1 叶",
                "2 分支B",
                "2.1 共享 (已展开)",
            ]
        )
        assert tree == expected


def test_unresolvable_refs_skipped():
    """References to non-existent skills are silently skipped."""
    with tempfile.TemporaryDirectory() as tmp:
        skills_dir = Path(tmp)
        _make_skill(skills_dir, "根", "[[存在]]和[[不存在]]和[[也存在]]")
        _make_skill(skills_dir, "存在", "叶子")
        _make_skill(skills_dir, "也存在", "叶子")
        reg = _hub_registry(skills_dir)
        tree = reg.build_skill_tree("根")
        # [[不存在]] is skipped, numbering is contiguous
        assert tree == "1 存在\n2 也存在"


def test_prose_wikilinks_ignored():
    """[[wikilink]] in prose that doesn't match a skill is ignored."""
    with tempfile.TemporaryDirectory() as tmp:
        skills_dir = Path(tmp)
        _make_skill(skills_dir, "技能A", "Follow [[wikilink]] and use [[技能B]]")
        _make_skill(skills_dir, "技能B", "叶子")
        reg = _hub_registry(skills_dir)
        tree = reg.build_skill_tree("技能A")
        # "wikilink" is not a registered skill, so skipped
        assert tree == "1 技能B"


def test_namespace_prefers_prefixed_remote_ref(monkeypatch):
    reg = SkillRegistry(registry_url="")
    calls: list[str] = []
    remote_content = {
        "default/_通用作战筹划": (
            "---\nname: default/_通用作战筹划\ndescription: test\n---\n"
            "先执行[[战场态势获取]]"
        ),
        "default/战场态势获取": (
            "---\nname: default/战场态势获取\ndescription: test\n---\n叶子节点"
        ),
    }

    def fake_fetch(name: str) -> str | None:
        calls.append(name)
        return remote_content.get(name)

    monkeypatch.setattr(reg, "fetch_remote_content", fake_fetch)

    assert reg._extract_namespace("default/_通用作战筹划") == "default/"
    tree = reg.build_skill_tree("default/_通用作战筹划")

    assert tree == "1 战场态势获取"
    assert calls == ["default/_通用作战筹划", "default/战场态势获取"]


def test_remote_resolution_falls_back_to_bare_name(monkeypatch):
    reg = SkillRegistry(registry_url="")
    calls: list[str] = []
    remote_content = {
        "default/_通用作战筹划": (
            "---\nname: default/_通用作战筹划\ndescription: test\n---\n包含[[任务分析]]"
        ),
        "任务分析": "---\nname: 任务分析\ndescription: test\n---\n叶子节点",
    }

    def fake_fetch(name: str) -> str | None:
        calls.append(name)
        return remote_content.get(name)

    monkeypatch.setattr(reg, "fetch_remote_content", fake_fetch)

    tree = reg.build_skill_tree("default/_通用作战筹划")

    assert tree == "1 任务分析"
    assert calls == [
        "default/_通用作战筹划",
        "default/任务分析",
        "任务分析",
    ]
