"""Tests for SKILL.md frontmatter `stages` / `parallel_modes` parsing.

Covers needs R1 (stages → canonical step manifest) and R2 (parallel_modes → launch dialog).
"""

from __future__ import annotations

import logging
import textwrap
from pathlib import Path

from blade_agent.host.skills import SkillRegistry
from blade_agent.host.skills.registry import (
    ParallelMode,
    StageSpec,
    StepSpec,
    _extract_parallel_modes,
    _extract_stages,
    _parse_frontmatter,
)
from tests._helpers import make_skill_disk_path


def _write_skill(skill_dir: Path, frontmatter: str, *, with_scripts: bool = False) -> None:
    skill_dir.mkdir(parents=True, exist_ok=True)
    (skill_dir / "SKILL.md").write_text(
        f"---\n{frontmatter}\n---\nbody\n",
        encoding="utf-8",
    )
    if with_scripts:
        scripts = skill_dir / "scripts"
        scripts.mkdir(exist_ok=True)
        for n in (1, 2, 3):
            (scripts / f"step{n}_demo.py").write_text("# stub\n", encoding="utf-8")


# ------------------------- _parse_frontmatter 行为 ------------------------


def test_parse_frontmatter_preserves_nested_structures() -> None:
    text = textwrap.dedent(
        """\
        name: demo
        stages:
          - id: a
            name: A
            steps:
              - {n: 1, label: s1}
        """
    )
    result = _parse_frontmatter(text)
    # 保留嵌套 list 结构（不再被 str() 扁平化）
    assert isinstance(result["stages"], list)
    assert result["stages"][0]["steps"][0]["n"] == 1


def test_parse_frontmatter_sandbox_special_case_kept() -> None:
    text = textwrap.dedent(
        """\
        name: demo
        sandbox:
          type: docker
        """
    )
    result = _parse_frontmatter(text)
    assert result["sandbox.type"] == "docker"
    assert "sandbox" not in result


# -------------------------- _extract_stages ------------------------------


def test_extract_stages_full_parsing() -> None:
    fm = _parse_frontmatter(
        textwrap.dedent(
            """\
            stages:
              - id: planning
                name: 前置规划
                steps:
                  - {n: 1, label: 态势分析}
                  - {n: 2, label: 威胁识别}
              - id: execution
                name: 打击执行
                steps:
                  - {n: 3, label: 武器配置}
            """
        )
    )
    stages = _extract_stages(fm)
    assert stages == (
        StageSpec(
            id="planning",
            name="前置规划",
            steps=(
                StepSpec(n=1, label="态势分析"),
                StepSpec(n=2, label="威胁识别"),
            ),
        ),
        StageSpec(
            id="execution",
            name="打击执行",
            steps=(StepSpec(n=3, label="武器配置"),),
        ),
    )


def test_extract_stages_returns_empty_when_missing() -> None:
    assert _extract_stages({}) == ()
    assert _extract_stages({"stages": None}) == ()
    assert _extract_stages({"stages": "not a list"}) == ()


def test_extract_stages_skips_malformed_steps() -> None:
    fm = {
        "stages": [
            {
                "id": "ok",
                "name": "OK",
                "steps": [
                    {"n": 1, "label": "good"},
                    {"n": "bad_int"},  # n 无法转 int
                    {"label": "missing_n"},
                    {"n": 2},  # 缺 label
                    {"n": 3, "label": "   "},  # 空白 label
                    "not a dict",
                    {"n": 4, "label": "ok2"},
                ],
            },
        ],
    }
    stages = _extract_stages(fm)
    assert stages[0].steps == (
        StepSpec(n=1, label="good"),
        StepSpec(n=4, label="ok2"),
    )


def test_extract_stages_skips_stage_missing_id_or_name() -> None:
    fm = {
        "stages": [
            {"name": "只有 name", "steps": [{"n": 1, "label": "x"}]},
            {"id": "only_id", "steps": [{"n": 1, "label": "x"}]},
            "not a dict",
            {"id": "", "name": "空 id", "steps": [{"n": 1, "label": "x"}]},
            {"id": "ok", "name": "ok", "steps": [{"n": 1, "label": "x"}]},
        ],
    }
    stages = _extract_stages(fm)
    assert len(stages) == 1
    assert stages[0].id == "ok"


# ------------------------ _extract_parallel_modes -------------------------


def test_extract_parallel_modes_full_parsing() -> None:
    fm = _parse_frontmatter(
        textwrap.dedent(
            """\
            parallel_modes:
              - id: defense
                name: 防御优先
                prompt_hint: 最大化生存
              - id: attack
                name: 攻击优先
                prompt_hint: 最大化毁伤
            """
        )
    )
    modes = _extract_parallel_modes(fm)
    assert modes == (
        ParallelMode(id="defense", name="防御优先", prompt_hint="最大化生存"),
        ParallelMode(id="attack", name="攻击优先", prompt_hint="最大化毁伤"),
    )


def test_extract_parallel_modes_returns_empty_when_missing() -> None:
    assert _extract_parallel_modes({}) == ()
    assert _extract_parallel_modes({"parallel_modes": None}) == ()


def test_extract_parallel_modes_skips_mode_missing_any_field() -> None:
    fm = {
        "parallel_modes": [
            {"id": "x", "name": "X", "prompt_hint": "hint"},  # ok
            {"id": "no_hint", "name": "NoHint"},  # 缺 prompt_hint
            {"name": "NoId", "prompt_hint": "h"},  # 缺 id
            {"id": "no_name", "prompt_hint": "h"},  # 缺 name
            {"id": "empty_hint", "name": "E", "prompt_hint": ""},  # 空白 hint
            "not a dict",
        ],
    }
    modes = _extract_parallel_modes(fm)
    assert len(modes) == 1
    assert modes[0].id == "x"


# --------- SkillRegistry._scan 全链路 + sanity check warn ---------


def test_skill_registry_populates_stages_and_modes(tmp_path: Path) -> None:
    skill_root = tmp_path / "skills"
    _write_skill(
        skill_root / make_skill_disk_path("demo", "skill"),
        textwrap.dedent(
            """\
            name: demo/skill
            description: demo
            stages:
              - id: s1
                name: S1
                steps:
                  - {n: 1, label: step one}
            parallel_modes:
              - {id: a, name: A, prompt_hint: hint-a}
            """
        ).strip(),
        with_scripts=True,
    )
    registry = SkillRegistry(registry_url="")
    meta = registry.get_session_skills(skill_root)[0]
    assert meta is not None
    assert len(meta.stages) == 1
    assert meta.stages[0].steps == (StepSpec(n=1, label="step one"),)
    assert meta.parallel_modes == (
        ParallelMode(id="a", name="A", prompt_hint="hint-a"),
    )


def test_skill_registry_stage_n_sanity_warn(tmp_path: Path, caplog) -> None:
    """stages[].steps.n 引用不存在的脚本时记录 warning 不 raise。"""
    skill_root = tmp_path / "skills"
    _write_skill(
        skill_root / make_skill_disk_path("demo", "skill"),
        textwrap.dedent(
            """\
            name: demo/skill
            stages:
              - id: s1
                name: S1
                steps:
                  - {n: 1, label: ok}
                  - {n: 99, label: ghost}
            """
        ).strip(),
        with_scripts=True,
    )
    with caplog.at_level(logging.WARNING, logger="blade_agent.host.skills.frontmatter"):
        SkillRegistry(registry_url="").get_session_skills(skill_root)
    assert any(
        "99" in record.message or "[99]" in record.message
        for record in caplog.records
    )


def test_skill_registry_without_frontmatter_fields(tmp_path: Path) -> None:
    skill_root = tmp_path / "skills"
    _write_skill(
        skill_root / make_skill_disk_path("demo", "skill"),
        "name: demo/skill\ndescription: 无新字段",
    )
    registry = SkillRegistry(registry_url="")
    meta = registry.get_session_skills(skill_root)[0]
    assert meta is not None
    assert meta.stages == ()
    assert meta.parallel_modes == ()
