from __future__ import annotations

from blade_agent.server.routes._solution_graph import extract_skill_references


def test_extract_skill_references_supports_blade_hub_and_mcp2cli_commands() -> None:
    body = """
    先执行 `blade hub skill search "合同 审查"` 查找候选。
    再执行 `blade hub skill use contract-review` 加载合同审查技能。
    如果需要工具，执行 `mcp2cli @risk-check-a1b2c3d4 analyze --file a.md`。
    旧格式仍兼容：GetSkillContent("legacy-skill")。
    """

    assert extract_skill_references(body) == [
        "legacy-skill",
        "contract-review",
    ]
