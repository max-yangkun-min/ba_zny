from __future__ import annotations

import os
import re
from collections.abc import Mapping
from pathlib import Path, PurePosixPath, PureWindowsPath
from typing import Any

import yaml

from blade_agent.host.paths import (
    ResolvedWorkspacePath,
    resolve_tool_path,
    to_display_cwd,
)

_PLANNING_WRITE_ALLOWLIST = frozenset({"PLAN.yaml"})
_MERMAID_FLOWCHART_PATTERN = re.compile(r"^flowchart\s+(?:TB|TD|BT|LR|RL)\b")
_MERMAID_NODE_LABEL_WITH_ASCII_QUOTE = re.compile(r"[\[\(\{][^\]\)\}\n]*\"[^\]\)\}\n]*[\]\)\}]")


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
    runtime_home: str | None = None,
    path_namespace: str = "sandbox",
    path_env: Mapping[str, str] | None = None,
) -> tuple[ResolvedWorkspacePath | None, str | None]:
    if path_namespace == "native":
        path_type = (
            PureWindowsPath
            if PureWindowsPath(cwd).drive or "\\" in cwd
            else PurePosixPath
        )
        basename = path_type(file_path).name
        workspace_root = path_type(cwd)
        display_plan_path = str(workspace_root / "PLAN.yaml")
    else:
        basename = Path(file_path).name
        workspace_root = Path(os.path.realpath(cwd))
        display_plan_path = to_display_cwd(cwd, rel="PLAN.yaml")
    if basename not in _PLANNING_WRITE_ALLOWLIST:
        allowlist = ", ".join(sorted(_PLANNING_WRITE_ALLOWLIST))
        return None, (
            f"规划模式下只能写入 {allowlist}，不允许写入: {file_path}。"
            f"请使用路径: {display_plan_path}"
        )

    resolved_path = resolve_tool_path(
        file_path,
        user_workspace=cwd,
        runtime_home=runtime_home,
        path_namespace=path_namespace,
        path_env=path_env,
    )
    resolved_parent = (
        path_type(resolved_path.as_display()).parent
        if path_namespace == "native"
        else resolved_path.as_host_path().parent
    )
    if resolved_parent != workspace_root:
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


def is_skill_flow_path(path: Path) -> bool:
    """技能编辑器工作区里的固定流程文件 skill_data/flows/<name>.yaml。"""
    return path.parts[-3:-1] == ("skill_data", "flows") and path.suffix in (".yaml", ".yml")


def validate_skill_flow(path: Path, content: str) -> tuple[str | None, str | None]:
    """写 flows/<name>.yaml 前用运行时同一套规则校验(与发布侧 bh 逐条对应);
    返回 (给助手的摘要, 错误)。"""
    from blade_agent.host.resources.flow import FLOW_NAME_RE, FlowError, parse_flow
    from blade_agent.host.resources.limits import LIMITS

    if path.suffix != ".yaml" or not FLOW_NAME_RE.match(path.stem):
        return None, f"流程文件名不合法: {path.name}(应为 flows/<小写名>.yaml,如 main.yaml)"
    if len(content.encode("utf-8")) > LIMITS.flow_file_bytes:
        return None, f"{path.name} 超过 {LIMITS.flow_file_bytes // 1024} KiB"
    try:
        data = yaml.safe_load(content)
    except (yaml.YAMLError, RecursionError) as exc:
        return None, f"{path.name} 不是合法的 YAML: {(str(exc).splitlines() or ['嵌套过深'])[0]}"
    try:
        flow = parse_flow(data, name=path.stem)
    except FlowError as exc:
        return None, f"{path.name} 不合法: {exc}"

    def count(steps) -> int:
        return sum(1 + sum(count(b) for b in s.branches) + count(s.then) + count(s.else_) for s in steps)

    role = "技能主体(触发技能就跑它)" if path.stem == "main" else "内部流程(正文里写「运行流程 `" + path.stem + "`」调用)"
    return f"流程校验通过: {path.name} 是{role},共 {count(flow.steps)} 步。", None


def validate_skill_md(
    content: str,
    *,
    workflow_titles: tuple[str, ...] = ("执行流程",),
) -> tuple[str | None, str | None]:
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

    workflow_title = next(
        (
            title
            for title in workflow_titles
            if extract_markdown_section(normalized, title) is not None
        ),
        None,
    )
    execution_flow = (
        extract_markdown_section(normalized, workflow_title)
        if workflow_title is not None
        else None
    )
    if execution_flow is None:
        expected = " / ".join(f"## {title}" for title in workflow_titles)
        return None, f"SKILL.md 缺少必选章节：{expected}。"

    mermaid_matches = re.findall(
        r"```mermaid\s*\n(.*?)```",
        execution_flow,
        flags=re.DOTALL,
    )
    if not mermaid_matches:
        return None, f"SKILL.md 的 ## {workflow_title} 章节必须包含 Mermaid 代码块。"

    for block in mermaid_matches:
        first_line = next((line.strip() for line in block.splitlines() if line.strip()), "")
        if not _MERMAID_FLOWCHART_PATTERN.match(first_line):
            continue
        mermaid_error = validate_mermaid_flowchart_block(block)
        if mermaid_error is not None:
            return None, mermaid_error
        summary = (
            f"解析结果: 技能名称 {name.strip()}\n"
            f"- 已识别必选章节：何时使用、{workflow_title}\n"
            f"- 已检测 Mermaid {first_line}"
        )
        return summary, None

    return None, "SKILL.md 的 Mermaid 代码块必须以合法的 flowchart 方向开头（如 TD、LR、TB、RL）。"


def validate_mermaid_flowchart_block(block: str) -> str | None:
    if _MERMAID_NODE_LABEL_WITH_ASCII_QUOTE.search(block):
        return (
            "SKILL.md 的 Mermaid 节点文本不能直接包含英文双引号。"
            "请改用中文引号（如 B[回复“喵”]），或去掉引号。"
        )
    return None
