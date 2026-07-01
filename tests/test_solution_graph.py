from __future__ import annotations

from blade_agent.server.routes._solution_graph import extract_skill_references


def test_extract_skill_references_supports_blade_skill_commands() -> None:
    body = """
    先执行 `blade skill search "合同 审查"` 查找候选。
    再执行 `blade skill use contract-review` 阅读合同审查技能。
    如果需要工具，执行 `blade skill run risk-check analyze --args '{"file": "a.md"}'`。
    旧格式仍兼容：GetSkillContent("legacy-skill")。
    """

    assert extract_skill_references(body) == [
        "legacy-skill",
        "contract-review",
        "risk-check",
    ]
