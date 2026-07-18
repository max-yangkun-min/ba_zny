"""Solution relationship graph helpers — skill extraction, resource scanning, graph building.

Extracted from ``solution_name.py`` to stay under the 1500-line limit.
"""

from __future__ import annotations

import ast
import json
import logging
import re
from pathlib import Path
from typing import Any

import yaml

log = logging.getLogger(__name__)


# 关系图谱用的 skill 提取辅助函数。
# 设计目标：在不真正 import tools.py 的前提下（避免副作用）拿到尽可能多的元数据，
# 让前端的技能卡片和详情面板有足够信息可展示。

_FRONTMATTER_RE = re.compile(r"^---\s*\n(.*?)\n---\s*\n(.*)$", re.DOTALL)
# 工作区里有些老 SKILL.md 没写 `---` 分隔符，直接以 `name: ...` 起头。
# 这种格式这里兜底解析：取开头连续若干行 `key: value`（允许嵌套/列表），
# 直到遇到空行或 `## ` 标题为止。
_FRONTMATTER_LOOSE_RE = re.compile(r"^([A-Za-z_][\w\-]*\s*:[^\n]*(?:\n[ \t]+[^\n]*)*)", re.MULTILINE)
_MERMAID_FENCE_RE = re.compile(r"```mermaid\s*\n(.*?)\n```", re.DOTALL)
_H2_SECTION_RE = re.compile(r"^##\s+(.+?)\s*$", re.MULTILINE)

# 段落标题归一化映射：不同技能模板用的标题略有差异，统一成查询 key
_SECTION_ALIASES = {
    "何时使用": "when_to_use",
    "使用场景": "when_to_use",
    "触发场景": "when_to_use",
    "工作流程": "workflow",
    "执行流程": "workflow",
    "工作原则": "principles",
    "原则": "principles",
    "注意事项": "notices",
    "注意": "notices",
    "前置条件": "prerequisites",
    "输入要求": "prerequisites",
    "输出要求": "outputs",
    "验证方式": "verification",
}

# AST 提取 tools.py 时跳过这些「被注入」的形参（由 runtime 注入，LLM 看不见）
_INJECTED_PARAM_NAMES = {"session_dir", "self", "cls"}


def split_frontmatter(content: str) -> tuple[dict[str, Any], str]:
    """解析 SKILL.md 的 YAML frontmatter，返回 (frontmatter_dict, body)。

    兼容两种格式：
    1. 标准 YAML frontmatter，用 `---` 包起来
    2. 宽松格式：文件开头就是 `name: ...` 这种 key: value，没分隔符。
       老工作区里有 AI 直接漏了 `---`，按宽松格式兜底解析。
    """
    match = _FRONTMATTER_RE.match(content)
    if match:
        try:
            data = yaml.safe_load(match.group(1)) or {}
        except Exception:
            data = {}
        if isinstance(data, dict):
            return data, match.group(2)

    # 宽松兜底：开头第一行是 `key: value` 时，扫连续 key-value 块当 frontmatter。
    if not content or content[0] not in ("a", "b", "c", "d", "e", "f", "g", "h", "i",
                                          "j", "k", "l", "m", "n", "o", "p", "q", "r",
                                          "s", "t", "u", "v", "w", "x", "y", "z",
                                          "A", "B", "C", "D", "E", "F", "G", "H", "I",
                                          "J", "K", "L", "M", "N", "O", "P", "Q", "R",
                                          "S", "T", "U", "V", "W", "X", "Y", "Z", "_"):
        return {}, content

    first_line = content.split("\n", 1)[0]
    if ":" not in first_line or first_line.lstrip().startswith("#"):
        return {}, content

    lines = content.split("\n")
    front_lines: list[str] = []
    body_start = 0
    for i, line in enumerate(lines):
        stripped = line.strip()
        if i == 0:
            front_lines.append(line)
            continue
        # 续行（以空格/tab 开头）算作上一条 key 的值
        if stripped == "" or line.startswith((" ", "\t")):
            if stripped == "":
                body_start = i
                break
            front_lines.append(line)
            continue
        # 遇到 `## ` 标题就停
        if stripped.startswith("## "):
            body_start = i
            break
        # 遇到下一个 `key: value` 算新的 frontmatter 条目
        if re.match(r"^[A-Za-z_][\w\-]*\s*:", line):
            front_lines.append(line)
            continue
        # 其他非 key-value、非空、非缩进、非标题的内容 → 视为正文开始
        body_start = i
        break
    else:
        body_start = len(lines)

    if not front_lines:
        return {}, content

    frontmatter_text = "\n".join(front_lines)
    try:
        data = yaml.safe_load(frontmatter_text) or {}
    except Exception:
        data = {}
    if not isinstance(data, dict):
        return {}, content

    body = "\n".join(lines[body_start:])
    return data, body


def extract_sections(body: str) -> dict[str, str]:
    """按 `## <标题>` 把 markdown 正文切成多段。返回 {section_key: 内容}。"""
    sections: dict[str, str] = {}
    matches = list(_H2_SECTION_RE.finditer(body))
    if not matches:
        return sections
    for i, m in enumerate(matches):
        title = m.group(1).strip()
        key = _SECTION_ALIASES.get(title)
        if not key:
            continue
        start = m.end()
        end = matches[i + 1].start() if i + 1 < len(matches) else len(body)
        # 去掉相邻的代码块 fence 和首尾空行
        content = body[start:end].strip()
        sections[key] = content
    return sections


def extract_mermaid(body: str) -> str | None:
    """从正文里抠出第一段 ```mermaid``` 代码块。"""
    m = _MERMAID_FENCE_RE.search(body)
    return m.group(1).strip() if m else None


def extract_steps(body: str, frontmatter: dict[str, Any]) -> list[dict[str, Any]]:
    """优先用 frontmatter.stages（结构化），降级到 body 里扫 "1. " / "1、" 编号行。

    降级策略：只在 `## 工作流程` / `## 执行流程` 段落内扫，避免把示例段落、
    注意事项里的编号也当成步骤。
    返回 [{n, label}]，按 n 升序，重复 n 只保留第一条。
    """
    steps: list[dict[str, Any]] = []
    raw_stages = frontmatter.get("stages")
    if isinstance(raw_stages, list):
        for stage in raw_stages:
            if not isinstance(stage, dict):
                continue
            inner = stage.get("steps")
            if not isinstance(inner, list):
                continue
            for item in inner:
                if not isinstance(item, dict):
                    continue
                raw_n = item.get("n")
                if raw_n is None:
                    continue
                try:
                    n = int(raw_n)
                except (TypeError, ValueError):
                    continue
                label = item.get("label")
                if not isinstance(label, str) or not label.strip():
                    continue
                steps.append({"n": n, "label": label.strip()})
    if steps:
        steps.sort(key=lambda x: x["n"])
        return steps

    # 降级：先定位 workflow 段（如果存在），只在该段里扫编号
    workflow_section = find_workflow_section(body)
    scan_text = workflow_section if workflow_section is not None else body

    numbered_re = re.compile(r"^\s*(\d+)\s*[.、]\s+(.+?)\s*$")
    for line in scan_text.splitlines():
        m = numbered_re.match(line)
        if not m:
            continue
        try:
            n = int(m.group(1))
        except ValueError:
            continue
        label = m.group(2).strip()
        # 跳过过长的行（可能是说明，不是步骤名）
        if len(label) > 200:
            label = label[:200] + "…"
        steps.append({"n": n, "label": label})
    steps.sort(key=lambda x: x["n"])
    # 去重（同一编号多次出现只保留第一条）
    seen: set[int] = set()
    deduped = [s for s in steps if not (s["n"] in seen or seen.add(s["n"]))]
    return deduped


def find_workflow_section(body: str) -> str | None:
    """定位 `## 工作流程` / `## 执行流程` 段正文；找不到返回 None。"""
    titles = ["工作流程", "执行流程"]
    for title in titles:
        marker = f"## {title}"
        idx = body.find(marker)
        if idx == -1:
            continue
        # 段落到下一个 ## 开头为止
        start = idx + len(marker)
        rest = body[start:]
        next_h2 = re.search(r"^##\s+", rest, re.MULTILINE)
        end = next_h2.start() if next_h2 else len(rest)
        return rest[:end]
    return None


def extract_tools_from_tools_py(tools_py_path: Path) -> list[dict[str, Any]]:
    """AST 解析 tools.py，提取用 @tool 装饰的函数信息（不实际执行模块）。

    返回 [{name, display_name, description, params}]。
    出错（语法错误、文件不可读）一律返回空列表，不影响图谱主流程。
    """
    if not tools_py_path.is_file():
        return []
    try:
        source = tools_py_path.read_text(encoding="utf-8")
        tree = ast.parse(source, filename=str(tools_py_path))
    except Exception as exc:
        log.debug("AST parse failed for %s: %s", tools_py_path, exc)
        return []

    results: list[dict[str, Any]] = []
    for node in ast.walk(tree):
        if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            continue
        decorator_names: list[str] = []
        override_name: str | None = None
        for dec in node.decorator_list:
            # @tool
            if isinstance(dec, ast.Name) and dec.id == "tool":
                decorator_names.append("tool")
            # @tool(...)
            elif isinstance(dec, ast.Call):
                func = dec.func
                func_name = None
                if isinstance(func, ast.Name):
                    func_name = func.id
                elif isinstance(func, ast.Attribute):
                    func_name = func.attr
                if func_name == "tool":
                    decorator_names.append("tool")
                    # 提取 name="xxx" / name='xxx'
                    for kw in dec.keywords:
                        if kw.arg == "name" and isinstance(kw.value, ast.Constant):
                            override_name = str(kw.value.value)
        if "tool" not in decorator_names:
            continue

        # 描述：docstring 第一段
        description = ""
        docstring = ast.get_docstring(node)
        if docstring:
            description = docstring.strip().split("\n\n", 1)[0].strip()

        # 参数：排除注入字段
        args = node.args
        param_names: list[str] = []
        for arg in list(args.args) + list(args.kwonlyargs):
            param_names.append(arg.arg)
        params = [p for p in param_names if p not in _INJECTED_PARAM_NAMES]

        results.append({
            "name": override_name or node.name,
            "display_name": override_name or node.name,
            "description": description,
            "params": params,
        })

    return results


def extract_scripts(skill_dir: Path) -> list[dict[str, str]]:
    """列出 scripts/ 下的脚本文件，按扩展名分类。"""
    scripts_dir = skill_dir / "scripts"
    if not scripts_dir.is_dir():
        return []
    out: list[dict[str, str]] = []
    for f in sorted(scripts_dir.iterdir()):
        if not f.is_file():
            continue
        suffix = f.suffix.lower()
        if suffix in {".sh", ".bash"}:
            kind = "shell"
        elif suffix == ".py":
            kind = "python"
        else:
            kind = "other"
        out.append({"name": f.name, "kind": kind})
    return out


def read_skill_origin(skill_dir: Path) -> tuple[str | None, str | None]:
    """从 .skill_id 文件读出导入溯源。返回 (origin_skill_id, source_kind)。

    source_kind: "imported"（有 .skill_id）/ "builtin"（frontmatter 标记 blade_builtin）/ "local"
    """
    skill_id_file = skill_dir / ".skill_id"
    origin: str | None = None
    if skill_id_file.is_file():
        try:
            value = skill_id_file.read_text(encoding="utf-8").strip()
            if value:
                origin = value
        except Exception:
            pass
    return origin, None  # source_kind 由调用方结合 frontmatter 决定


def extract_bladehub_metadata(skill_dir: Path) -> dict[str, Any]:
    """读取 BladeHub 风格 skill 的元数据。

    BladeHub 导入的 skill 相比默认规范多出这些附加物：
    - `metadata.json`：版本历史 {latest, release, versions: [{version, created_at}]}
    - `references/`：补充参考文档（SKILL.md 用 markdown 链接引用）
    - `data/`：原始数据 / schema 文件
    - `versions/`：旧版本快照目录
    - `COMMAND.md`：替代 SKILL.md 的入口文件（部分 skill 走这个）

    标准 skill 没有这些，函数会返回空 dict。
    """
    out: dict[str, Any] = {
        "latest_version": None,
        "release_version": None,
        "version_count": 0,
        "versions": [],
        "references": [],
        "data_files": [],
        "has_versions_dir": False,
        "has_command_md": False,
        "entry_file": "SKILL.md",
    }

    # 1) metadata.json
    metadata_json = skill_dir / "metadata.json"
    if metadata_json.is_file():
        try:
            raw = json.loads(metadata_json.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                out["latest_version"] = str(raw.get("latest") or "") or None
                out["release_version"] = str(raw.get("release") or "") or None
                versions_raw = raw.get("versions")
                if isinstance(versions_raw, list):
                    versions: list[dict[str, str]] = []
                    for v in versions_raw:
                        if not isinstance(v, dict):
                            continue
                        ver = str(v.get("version") or "").strip()
                        if not ver:
                            continue
                        versions.append({
                            "version": ver,
                            "created_at": str(v.get("created_at") or ""),
                        })
                    # 按 created_at 倒序（最新的在前）
                    versions.sort(key=lambda x: x["created_at"], reverse=True)
                    out["versions"] = versions
                    out["version_count"] = len(versions)
        except Exception as exc:
            log.debug("failed to parse metadata.json in %s: %s", skill_dir.name, exc)

    # 2) references/ 目录（递归收集所有文件，相对路径）
    references_dir = skill_dir / "references"
    if references_dir.is_dir():
        for f in sorted(references_dir.rglob("*")):
            if f.is_file():
                rel = f.relative_to(references_dir).as_posix()
                out["references"].append(rel)

    # 3) data/ 目录（递归收集，与 references 区别只在语义）
    data_dir = skill_dir / "data"
    if data_dir.is_dir():
        for f in sorted(data_dir.rglob("*")):
            if f.is_file():
                rel = f.relative_to(data_dir).as_posix()
                out["data_files"].append(rel)

    # 4) versions/ 目录
    versions_dir = skill_dir / "versions"
    if versions_dir.is_dir():
        out["has_versions_dir"] = True

    # 5) 入口文件探测
    if (skill_dir / "COMMAND.md").is_file() and not (skill_dir / "SKILL.md").is_file():
        out["has_command_md"] = True
        out["entry_file"] = "COMMAND.md"
    elif (skill_dir / "COMMAND.md").is_file() and (skill_dir / "SKILL.md").is_file():
        # 两者都有：COMMAND.md 优先（与 registry_download.py 行为一致）
        out["has_command_md"] = True
        out["entry_file"] = "COMMAND.md"

    return out


def extract_bladehub_frontmatter(frontmatter: dict[str, Any]) -> dict[str, Any]:
    """从 frontmatter 里抠出 BladeHub 特有的字段（与默认规范不一样）。"""
    # sandbox.type 可能是嵌套 dict 或平铺字符串
    sandbox_type: str | None = None
    sandbox_raw = frontmatter.get("sandbox")
    if isinstance(sandbox_raw, dict):
        t = sandbox_raw.get("type")
        if isinstance(t, str) and t.strip():
            sandbox_type = t.strip()
    elif isinstance(sandbox_raw, str) and sandbox_raw.strip():
        sandbox_type = sandbox_raw.strip()
    if not sandbox_type:
        # 兼容旧的平铺 key
        flat = frontmatter.get("sandbox.type") or frontmatter.get("sandbox_type")
        if isinstance(flat, str) and flat.strip():
            sandbox_type = flat.strip()

    # allowed-tools：数组或逗号/空格分隔的字符串都支持
    allowed_tools: list[str] = []
    raw_tools = frontmatter.get("allowed-tools") or frontmatter.get("allowed_tools")
    if isinstance(raw_tools, list):
        for t in raw_tools:
            if isinstance(t, str) and t.strip():
                allowed_tools.append(t.strip())
    elif isinstance(raw_tools, str):
        # 逗号、分号或空白都当分隔符
        import re as _re
        allowed_tools = [s.strip() for s in _re.split(r"[,;\s]+", raw_tools) if s.strip()]

    return {
        "sandbox_type": sandbox_type,
        "allowed_tools": allowed_tools,
    }


def load_skill_resources(skill_dir: Path) -> list[dict[str, Any]]:
    """读 skill 自己的 resource/ 和 references/ 目录，返回该 skill 依赖的资源列表。

    一个资源文件 = 一个 dict（id/name/type/subtype/description）。
    resource/ 下的 JSON 按配置字段读取，references/ 下的文件按文件名注册为引用资源。
    与全局资源池的区别：本函数只看自己目录，不去重。
    """
    out: list[dict[str, Any]] = []

    resource_dir = skill_dir / "resource"
    if resource_dir.is_dir():
        for res_file in sorted(resource_dir.glob("*.json")):
            try:
                raw = json.loads(res_file.read_text(encoding="utf-8"))
            except Exception:
                continue
            if not isinstance(raw, dict):
                continue
            out.append({
                "id": str(raw.get("id") or res_file.stem),
                "name": str(raw.get("name") or res_file.stem),
                "type": str(raw.get("type") or raw.get("_type") or "tool"),
                "subtype": str(raw.get("subtype") or raw.get("_subtype") or ""),
                "description": str(raw.get("description") or ""),
            })

    references_dir = skill_dir / "references"
    if references_dir.is_dir():
        for ref_file in sorted(references_dir.rglob("*")):
            if not ref_file.is_file():
                continue
            rel = ref_file.relative_to(references_dir).as_posix()
            out.append({
                "id": rel,
                "name": ref_file.stem,
                "type": "reference",
                "subtype": ref_file.suffix.lstrip(".") or "unknown",
                "description": f"引用文档: {rel}",
            })

    return out


def build_skill_node(skill_dir: Path, skills_dir: Path) -> dict[str, Any] | None:
    """组装单个 skill 的完整图谱节点数据。SKILL.md 缺失时返回 None。"""
    skill_md_file = skill_dir / "SKILL.md"
    if not skill_md_file.is_file():
        return None
    try:
        content = skill_md_file.read_text(encoding="utf-8")
    except Exception as exc:
        log.warning("failed to read SKILL.md in %s: %s", skill_dir.name, exc)
        return None

    frontmatter, body = split_frontmatter(content)
    name = str(frontmatter.get("name") or skill_dir.name).strip()
    description = str(frontmatter.get("description") or "").strip()
    summary = str(frontmatter.get("summary") or "").strip()

    tools = extract_tools_from_tools_py(skill_dir / "tools.py")
    tool_names = [t["name"] for t in tools]
    scripts = extract_scripts(skill_dir)
    resources = load_skill_resources(skill_dir)
    steps = extract_steps(body, frontmatter)
    mermaid = extract_mermaid(body)
    sections = extract_sections(body)

    origin_skill_id, _ = read_skill_origin(skill_dir)
    is_builtin = bool(frontmatter.get("blade_builtin"))
    if origin_skill_id:
        source = "imported"
        source_label = "来自 BladeHub"
    elif is_builtin:
        source = "builtin"
        source_label = "内置"
    else:
        source = "local"
        source_label = "工作区"

    # BladeHub 特有元数据：metadata.json / references / data / versions / COMMAND.md
    bladehub_meta = extract_bladehub_metadata(skill_dir)
    bladehub_fm = extract_bladehub_frontmatter(frontmatter)

    return {
        # 标识
        "id": name,
        "dir": skill_dir.name,
        "name": name,
        # 描述
        "description": description,
        "summary": summary,
        # 数量徽标
        "tool_count": len(tools),
        "script_count": len(scripts),
        "resource_count": len(resources),
        "step_count": len(steps),
        "reference_count": len(bladehub_meta["references"]),
        "data_file_count": len(bladehub_meta["data_files"]),
        # 状态
        "has_tools": bool(tools),
        "has_scripts": bool(scripts),
        "has_resources": bool(resources),
        "has_steps": bool(steps),
        "has_mermaid": mermaid is not None,
        "has_references": bool(bladehub_meta["references"]),
        "has_data_files": bool(bladehub_meta["data_files"]),
        "has_versions": bool(bladehub_meta["versions"]),
        "is_builtin": is_builtin,
        "source": source,
        "source_label": source_label,
        # 详情
        "tools": tool_names,  # 兼容旧字段（纯名字列表）
        "tool_details": tools,
        "scripts": scripts,
        "skill_resources": resources,
        "steps": steps,
        "mermaid": mermaid,
        "sections": sections,
        "origin_skill_id": origin_skill_id,
        "frontmatter_keys": sorted(str(k) for k in frontmatter.keys()),
        # BladeHub 特有：版本 + 附加资源 + frontmatter 透传
        "latest_version": bladehub_meta["latest_version"],
        "release_version": bladehub_meta["release_version"],
        "version_count": bladehub_meta["version_count"],
        "versions": bladehub_meta["versions"],
        "references": bladehub_meta["references"],
        "data_files": bladehub_meta["data_files"],
        "has_versions_dir": bladehub_meta["has_versions_dir"],
        "has_command_md": bladehub_meta["has_command_md"],
        "entry_file": bladehub_meta["entry_file"],
        "sandbox_type": bladehub_fm["sandbox_type"],
        "allowed_tools": bladehub_fm["allowed_tools"],
        # raw text for relationship graph (skill->skill references)
        "_raw_body": body,
    }


_SKILL_REF_PATTERNS: list[re.Pattern[str]] = [
    re.compile(r"""GetSkillContent\(\s*["']([^"']+)["']\s*\)"""),
    re.compile(r"""LoadSkillTools\(\s*["']([^"']+)["']\s*\)"""),
    re.compile(r"""RunSkillTool\(\s*["']([^"']+)["']\s*,"""),
    re.compile(r"""(?:^|[\s`])blade\s+skill\s+use\s+([^\s`"';&|]+)"""),
    re.compile(r"""(?:^|[\s`])blade\s+skill\s+run\s+([^\s`"';&|]+)\s+[^\s`"';&|]+"""),
    re.compile(r"""(?:^|[\s`])blade\s+hub\s+skill\s+use\s+([^\s`"';&|]+)"""),
]


def extract_skill_references(skill_body: str) -> list[str]:
    """Heuristically extract referenced skill ids from SKILL.md body.

    We treat legacy calls (`GetSkillContent("x")`, `LoadSkillTools("x")`,
    `RunSkillTool("x", ...)`) and explicit Blade Hub use calls as skill-to-skill
    references. Legacy Blade Skill CLI calls remain readable for existing Hub
    content. Search commands are intentionally not references.
    """
    if not skill_body:
        return []
    refs: list[str] = []
    for pat in _SKILL_REF_PATTERNS:
        for m in pat.finditer(skill_body):
            value = (m.group(1) or "").strip()
            if value:
                refs.append(value)
    # de-dup while keeping order
    seen: set[str] = set()
    out: list[str] = []
    for r in refs:
        if r in seen:
            continue
        seen.add(r)
        out.append(r)
    return out


# ---------------------------------------------------------------------------
#  Solution 根目录资源扫描（关系图谱「资源」列）
# ---------------------------------------------------------------------------

_SOLUTION_RESOURCE_DIRS = ("data", "resource", "references")
_SKIP_RESOURCE_DIR_NAMES = frozenset({"__pycache__", ".git", "node_modules", ".venv", "venv"})
_TEXT_LIKE_SUFFIXES = frozenset({
    ".json", ".yaml", ".yml", ".md", ".markdown", ".txt", ".csv", ".tsv",
    ".xml", ".html", ".htm", ".css", ".js", ".ts", ".tsx", ".jsx", ".py",
    ".sql", ".toml", ".ini", ".cfg", ".conf", ".env", ".j2", ".jinja", ".jinja2",
    ".sh", ".bash", ".zsh", ".bat", ".ps1", ".log", ".properties", ".rst",
})
_MAX_RESOURCE_CONTENT_BYTES = 512 * 1024


def _should_skip_resource_path(rel: Path) -> bool:
    """跳过缓存目录等；允许 data/.env 这类文件。"""
    for part in rel.parts[:-1]:
        if part in _SKIP_RESOURCE_DIR_NAMES:
            return True
        if part.startswith(".") and part not in {".", ".."}:
            return True
    return False


def _read_resource_file_content(path: Path) -> tuple[str | None, str, int, bool]:
    """读取资源文件预览内容。返回 (content, content_type, size_bytes, truncated)。

    拒绝读取 symlink:graph scanner 调用方已经做了 symlink 跳过,但
    这里再做一次兜底,防止其他未走 scanner 的调用方把指向 host 敏感
    文件的 symlink 内容读进 payload。
    """
    if path.is_symlink():
        return None, "symlink", 0, False
    try:
        size = path.stat().st_size
    except OSError:
        return None, "unreadable", 0, False

    suffix = path.suffix.lower()
    if path.name.endswith(".openapi.json"):
        suffix = ".json"

    is_text_like = suffix in _TEXT_LIKE_SUFFIXES or suffix == ""
    if not is_text_like:
        try:
            with path.open("rb") as handle:
                if b"\x00" in handle.read(8192):
                    return None, "binary", size, False
        except OSError:
            return None, "unreadable", size, False

    truncated = size > _MAX_RESOURCE_CONTENT_BYTES
    try:
        raw = path.read_bytes()
        if truncated:
            raw = raw[:_MAX_RESOURCE_CONTENT_BYTES]
        text = raw.decode("utf-8")
    except UnicodeDecodeError:
        return None, "binary", size, False
    except OSError:
        return None, "unreadable", size, False

    content_type = "json" if suffix == ".json" and not truncated else "text"
    if content_type == "json":
        try:
            text = json.dumps(json.loads(text), ensure_ascii=False, indent=2)
        except Exception:
            content_type = "text"
    return text, content_type, size, truncated


def load_solution_root_resources(solution_dir: Path) -> list[dict[str, Any]]:
    """扫描 solution 根目录下 data/、resource/、references/ 中的文件（非仅 JSON）。"""
    resources: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    solution_dir_resolved = solution_dir.resolve()

    for source_dir_name in _SOLUTION_RESOURCE_DIRS:
        root = solution_dir / source_dir_name
        if not root.is_dir():
            continue
        for file_path in sorted(root.rglob("*")):
            # 跳过软链:solution_name 下塞一个软链指向 host 敏感文件
            # (例如 references/secret -> /workspace/.../.env),默认 rglob /
            # is_file() 会跟随软链并把目标内容读进 graph payload,
            # 绕过 export/register/copy 路径上的 symlink 防护。
            if file_path.is_symlink():
                continue
            if not file_path.is_file():
                continue
            # 防御性二次校验:即使 is_file() 不跟随,解析后实路径仍可能
            # 落在 solution_dir 之外(例如 mounted bind),这里确认一下。
            try:
                file_path.resolve(strict=True).relative_to(solution_dir_resolved)
            except (OSError, ValueError):
                continue
            rel = file_path.relative_to(solution_dir)
            if _should_skip_resource_path(rel):
                continue

            rel_posix = rel.as_posix()
            if rel_posix in seen_ids:
                continue
            seen_ids.add(rel_posix)

            name = file_path.name
            res_type = source_dir_name
            subtype = file_path.suffix.lstrip(".").lower() or "file"
            description = ""

            if file_path.suffix.lower() == ".json":
                try:
                    raw = json.loads(file_path.read_text(encoding="utf-8"))
                    if isinstance(raw, dict):
                        name = str(raw.get("name") or file_path.name)
                        res_type = str(raw.get("type") or raw.get("_type") or source_dir_name)
                        subtype = str(raw.get("subtype") or raw.get("_subtype") or subtype)
                        description = str(raw.get("description") or "")
                except Exception:
                    pass

            content, content_type, size_bytes, content_truncated = _read_resource_file_content(
                file_path,
            )

            resources.append({
                "id": rel_posix,
                "name": name,
                "type": res_type,
                "subtype": subtype,
                "description": description or f"{source_dir_name}/ 下的文件",
                "file_path": rel_posix,
                "source_dir": source_dir_name,
                "content": content,
                "content_type": content_type,
                "size_bytes": size_bytes,
                "content_truncated": content_truncated,
            })

    return resources
