from __future__ import annotations

from pathlib import Path

import yaml

from ._file_read_guidance import _LARGE_TEXT_THRESHOLD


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


def validate_skill_md(content: str) -> tuple[str | None, str | None]:
    normalized = content.replace("\r\n", "\n")
    lines = normalized.split("\n")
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

    text = normalized.removesuffix("\n")
    numbered_chars = len(text) + 7 * (text.count("\n") + 1)
    if numbered_chars + len("\n\n[checksum: ]") + 32 > _LARGE_TEXT_THRESHOLD:
        return None, "SKILL.md 含行号与校验值后超过 Read 的 20000 字符上限，请把细节移到单独的参考文件。"
    return f"解析结果: 技能名称 {name.strip()}", None
