from __future__ import annotations

import os
import re
from pathlib import Path
from typing import Any

import yaml

from blade_agent.host.paths import (
    PathOutsideWorkspaceError,
    ResolvedWorkspacePath,
    resolve_tool_path,
    to_display_cwd,
)

_PLANNING_WRITE_ALLOWLIST = frozenset({"PLAN.yaml"})
_MERMAID_FLOWCHART_PATTERN = re.compile(r"^flowchart\s+(?:TB|TD|BT|LR|RL)\b")
_MERMAID_NODE_LABEL_WITH_ASCII_QUOTE = re.compile(r"[\[\(\{][^\]\)\}\n]*\"[^\]\)\}\n]*[\]\)\}]")
_MERMAID_VALIDATOR_TIMEOUT_SECONDS = 8


def count_plan_steps(items: list[Any]) -> int:
    count = 0
    for item in items:
        if not isinstance(item, dict):
            continue
        count += 1
        children = item.get("children")
        if isinstance(children, list):
            count += count_plan_steps(children)
    return count


def format_plan_parse_feedback(content: str) -> str:
    from blade_agent.host.orchestrator.tasks import (
        _extract_execution_steps,
        format_step_list,
        validate_plan_yaml,
    )

    try:
        data = yaml.safe_load(content)
    except yaml.YAMLError as exc:
        return f"PLAN.yaml YAML 语法错误: {exc}"

    errors = validate_plan_yaml(data)
    if errors:
        return "PLAN.yaml 校验失败:\n- " + "\n- ".join(errors)

    assert isinstance(data, dict)
    steps = _extract_execution_steps(data)
    if not steps:
        return (
            "未能从 PLAN.yaml 中解析出任何步骤。请检查格式：\n"
            "- 顶层必须包含 title / objective\n"
            "- 顶层必须包含非空 steps\n"
            "- 非叶子节点必须包含非空 skill"
        )

    lines = [f"解析结果: 共识别 {count_plan_steps(steps)} 个步骤"]
    lines.extend(format_step_list(steps, indent="  "))
    return "\n".join(lines)


def validate_planning_write_path(
    file_path: str,
    cwd: str,
    *,
    sandbox_enabled: bool = False,
) -> tuple[ResolvedWorkspacePath | None, str | None]:
    basename = Path(file_path).name
    workspace_root = Path(os.path.realpath(cwd))
    display_plan_path = to_display_cwd(cwd, sandbox_enabled=sandbox_enabled, rel="PLAN.yaml")
    if basename not in _PLANNING_WRITE_ALLOWLIST:
        allowlist = ", ".join(sorted(_PLANNING_WRITE_ALLOWLIST))
        return None, (
            f"规划模式下只能写入 {allowlist}，不允许写入: {file_path}。"
            f"请使用路径: {display_plan_path}"
        )

    try:
        resolved_path = resolve_tool_path(
            file_path,
            user_workspace=cwd,
            sandbox_enabled=sandbox_enabled,
        )
    except PathOutsideWorkspaceError:
        return None, (
            f"规划模式下不允许写入工作区外的文件: {file_path}。"
            f"可写路径: {display_plan_path}"
        )
    if resolved_path.as_host_path().parent != workspace_root:
        return None, (
            f"PLAN.yaml 必须位于工作区根目录，不允许写入: {file_path}。"
            f"请使用路径: {display_plan_path}"
        )
    return resolved_path, None


def normalize_plan_yaml(content: str) -> tuple[str | None, str | None]:
    from blade_agent.host.orchestrator.tasks import (
        _check_no_circular_refs,
        assign_step_ids,
        validate_plan_yaml,
    )

    try:
        data = yaml.safe_load(content)
    except yaml.YAMLError as exc:
        return None, f"PLAN.yaml YAML 语法不合法，拒绝写入: {exc}"

    try:
        _check_no_circular_refs(data)
    except ValueError as exc:
        return None, str(exc)

    errors = validate_plan_yaml(data)
    if errors:
        return None, "PLAN.yaml 校验失败，拒绝写入:\n- " + "\n- ".join(errors)

    assert isinstance(data, dict)
    raw_steps = data.get("steps")
    if isinstance(raw_steps, list):
        assign_step_ids(raw_steps)

    normalized = yaml.dump(data, allow_unicode=True, sort_keys=False)
    return normalized, None


def extract_markdown_section(content: str, title: str) -> str | None:
    normalized = content.replace("\r\n", "\n")
    pattern = re.compile(rf"(?ms)^## {re.escape(title)}\s*$\n(.*?)(?=^## |\Z)")
    match = pattern.search(normalized)
    if match is None:
        return None
    return match.group(1)


def is_skill_md_path(path: Path) -> bool:
    return path.parts[-2:] == ("skill_data", "SKILL.md")


def validate_skill_md(content: str) -> tuple[str | None, str | None]:
    normalized = content.replace("\r\n", "\n")
    lines = normalized.splitlines()
    if not lines or lines[0].strip() != "---":
        return None, "SKILL.md 缺少 YAML frontmatter。"

    frontmatter_end = None
    for index, line in enumerate(lines[1:], start=1):
        if line.strip() == "---":
            frontmatter_end = index
            break
    if frontmatter_end is None:
        return None, "SKILL.md 的 YAML frontmatter 未正确结束。"

    frontmatter_text = "\n".join(lines[1:frontmatter_end])
    try:
        frontmatter = yaml.safe_load(frontmatter_text)
    except yaml.YAMLError as exc:
        return None, f"SKILL.md 的 YAML frontmatter 不合法：{exc}"
    if not isinstance(frontmatter, dict):
        return None, "SKILL.md 的 YAML frontmatter 必须是对象。"

    name = frontmatter.get("name")
    if not isinstance(name, str) or not name.strip():
        return None, "SKILL.md frontmatter 中的 name 必须是非空字符串。"
    description = frontmatter.get("description")
    if not isinstance(description, str) or not description.strip():
        return None, "SKILL.md frontmatter 中的 description 必须是非空字符串。"

    when_to_use = extract_markdown_section(normalized, "何时使用")
    if when_to_use is None:
        return None, "SKILL.md 缺少必选章节：## 何时使用。"

    execution_flow = extract_markdown_section(normalized, "执行流程")
    if execution_flow is None:
        return None, "SKILL.md 缺少必选章节：## 执行流程。"

    mermaid_matches = re.findall(
        r"```mermaid\s*\n(.*?)```",
        execution_flow,
        flags=re.DOTALL,
    )
    if not mermaid_matches:
        return None, "SKILL.md 的 ## 执行流程 章节必须包含 Mermaid 代码块。"

    for block in mermaid_matches:
        first_line = next((line.strip() for line in block.splitlines() if line.strip()), "")
        if not _MERMAID_FLOWCHART_PATTERN.match(first_line):
            continue
        mermaid_error = validate_mermaid_flowchart_block(block)
        if mermaid_error is not None:
            return None, mermaid_error
        summary = (
            f"解析结果: 技能名称 {name.strip()}\n"
            "- 已识别必选章节：何时使用、执行流程\n"
            f"- 已检测 Mermaid {first_line}"
        )
        return summary, None

    return None, "SKILL.md 的 Mermaid 代码块必须以合法的 flowchart 方向开头（如 TD、LR、TB、RL）。"


def validate_mermaid_flowchart_block(block: str) -> str | None:
    cli_error = _validate_mermaid_with_mmdc(block)
    if cli_error is not None:
        return cli_error

    if _MERMAID_NODE_LABEL_WITH_ASCII_QUOTE.search(block):
        return (
            "SKILL.md 的 Mermaid 节点文本不能直接包含英文双引号。"
            "请改用中文引号（如 B[回复“喵”]），或去掉引号。"
        )
    return None


def _validate_mermaid_with_mmdc(block: str) -> str | None:
    try:
        svg = _render_mermaid_svg(block)
    except TimeoutError:
        return "SKILL.md 的 Mermaid 校验超时，请简化流程图后重试。"
    except Exception as exc:
        return f"SKILL.md 的 Mermaid 校验器执行失败：{exc}"
    if svg:
        return None
    return "SKILL.md 的 Mermaid 语法不合法。"


def _render_mermaid_svg(block: str) -> str | None:
    from mmdc import MermaidConverter

    renderable_block = re.sub(r"^\s*flowchart\b", "graph", block, count=1)
    result = MermaidConverter(timeout=_MERMAID_VALIDATOR_TIMEOUT_SECONDS).convert(input=renderable_block)
    return result if isinstance(result, str) else None
