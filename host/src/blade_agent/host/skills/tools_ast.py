"""Static summaries for LangChain tools declared by a skill.

工具签名靠 AST 静态分析得到，不执行 ``tools.py``、不安装依赖（这正是 use 阶段
能秒回的原因）。很多技能把 ``tools.py`` 写成纯汇总文件——``from scripts.stepN
import xxx`` 再列进 ``__all__``，真正的 ``@tool`` 拆在子模块里。所以解析入口文件
时必须跟随这种 re-export，到子模块文件里找对应的 ``@tool`` 定义。
"""

from __future__ import annotations

import ast
import posixpath
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

# 给定相对技能根目录的 POSIX 文件路径（如 "scripts/step2.py"），返回文件源码；
# 文件不存在时返回 None。host 技能用本地文件系统读，容器技能用 exec cat 预读。
FileReader = Callable[[str], str | None]

# 跟随 re-export 的最大深度，防止子模块互相 import 造成死循环。
_MAX_FOLLOW_DEPTH = 5


@dataclass(frozen=True)
class ToolAstSummary:
    name: str
    description: str
    signature: dict[str, Any]


@dataclass
class _ModuleInfo:
    # 本文件直接定义的 @tool：函数名 -> 摘要
    direct: dict[str, ToolAstSummary] = field(default_factory=dict)
    # re-export 的导入：绑定名 -> (子模块里的原始名, 候选文件相对路径)
    imports: dict[str, tuple[str, list[str]]] = field(default_factory=dict)
    # 导出顺序：优先 __all__，否则本文件 @tool + 导入名
    exported: list[str] = field(default_factory=list)


def summarize_skill_tools(skill_dir: Path) -> list[ToolAstSummary]:
    """Best-effort static extraction of ``@tool`` summaries for a host skill."""

    def read_file(rel: str) -> str | None:
        path = skill_dir / rel
        if path.is_file():
            try:
                return path.read_text(encoding="utf-8")
            except OSError:
                return None
        return None

    return summarize_tools_entry(read_file)


def summarize_tools_entry(read_file: FileReader) -> list[ToolAstSummary]:
    """解析技能的工具入口（tools.py / tools/__init__.py）并跟随 re-export。"""
    for entry in ("tools.py", "tools/__init__.py"):
        source = read_file(entry)
        if source is None:
            continue
        info = _parse_module(source, posixpath.dirname(entry))
        summaries: list[ToolAstSummary] = []
        for name in info.exported:
            summary = _resolve(name, info, read_file, depth=0, seen=frozenset())
            if summary is not None:
                summaries.append(summary)
        return summaries
    return []


def summarize_tools_source(source: str) -> list[ToolAstSummary]:
    """只解析当前源码里直接定义的 @tool（不跟随 re-export）。"""
    return list(_parse_tools_in_source(source).values())


def _resolve(
    binding: str,
    info: _ModuleInfo,
    read_file: FileReader,
    *,
    depth: int,
    seen: frozenset[str],
) -> ToolAstSummary | None:
    if depth > _MAX_FOLLOW_DEPTH:
        return None
    if binding in info.direct:
        return info.direct[binding]
    imported = info.imports.get(binding)
    if imported is None:
        return None
    original, rel_paths = imported
    for rel in rel_paths:
        if rel in seen:
            continue
        source = read_file(rel)
        if source is None:
            continue
        sub_info = _parse_module(source, posixpath.dirname(rel))
        summary = _resolve(
            original, sub_info, read_file, depth=depth + 1, seen=seen | {rel}
        )
        if summary is not None:
            return summary
    return None


def _parse_module(source: str, entry_dir: str) -> _ModuleInfo:
    try:
        module = ast.parse(source)
    except SyntaxError:
        return _ModuleInfo()
    info = _ModuleInfo()
    all_names: list[str] | None = None
    for node in module.body:
        if isinstance(node, ast.FunctionDef | ast.AsyncFunctionDef):
            tool_name = _tool_name(node)
            if tool_name is not None:
                info.direct[node.name] = ToolAstSummary(
                    name=tool_name,
                    description=_first_doc_sentence(ast.get_docstring(node) or ""),
                    signature=_signature_schema(node),
                )
        elif isinstance(node, ast.ImportFrom):
            rel_paths = _import_rel_paths(node.module, node.level, entry_dir)
            if not rel_paths:
                continue
            for alias in node.names:
                if alias.name == "*":
                    continue
                binding = alias.asname or alias.name
                info.imports[binding] = (alias.name, rel_paths)
        elif isinstance(node, ast.Assign):
            if any(
                isinstance(target, ast.Name) and target.id == "__all__"
                for target in node.targets
            ):
                parsed = _string_list(node.value)
                if parsed is not None:
                    all_names = parsed
    if all_names is not None:
        info.exported = all_names
    else:
        info.exported = list(info.direct.keys()) + [
            binding for binding in info.imports if binding not in info.direct
        ]
    return info


def _import_rel_paths(module: str | None, level: int, entry_dir: str) -> list[str]:
    """把 ``from <module> import ...`` 映射成技能根目录下的候选文件路径。"""
    if level == 0:
        if not module:
            return []
        base = module.replace(".", "/")
    else:
        base_parts = [part for part in entry_dir.split("/") if part]
        up = level - 1
        if up:
            if up > len(base_parts):
                return []
            base_parts = base_parts[: len(base_parts) - up]
        if module:
            base_parts += module.split(".")
        if not base_parts:
            return []
        base = "/".join(base_parts)
    return [f"{base}.py", f"{base}/__init__.py"]


def _string_list(node: ast.AST) -> list[str] | None:
    if not isinstance(node, ast.List | ast.Tuple):
        return None
    values: list[str] = []
    for element in node.elts:
        if isinstance(element, ast.Constant) and isinstance(element.value, str):
            values.append(element.value)
    return values


def _parse_tools_in_source(source: str) -> dict[str, ToolAstSummary]:
    try:
        module = ast.parse(source)
    except SyntaxError:
        return {}
    summaries: dict[str, ToolAstSummary] = {}
    for node in module.body:
        if not isinstance(node, ast.FunctionDef | ast.AsyncFunctionDef):
            continue
        tool_name = _tool_name(node)
        if tool_name is None:
            continue
        summaries[node.name] = ToolAstSummary(
            name=tool_name,
            description=_first_doc_sentence(ast.get_docstring(node) or ""),
            signature=_signature_schema(node),
        )
    return summaries


def _tool_name(node: ast.FunctionDef | ast.AsyncFunctionDef) -> str | None:
    for decorator in node.decorator_list:
        name = _decorator_name(decorator)
        if name != "tool":
            continue
        explicit = _decorator_explicit_name(decorator)
        return explicit or node.name
    return None


def _decorator_name(node: ast.AST) -> str:
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        return node.attr
    if isinstance(node, ast.Call):
        return _decorator_name(node.func)
    return ""


def _decorator_explicit_name(node: ast.AST) -> str:
    if not isinstance(node, ast.Call):
        return ""
    if node.args:
        first = node.args[0]
        if isinstance(first, ast.Constant) and isinstance(first.value, str):
            return first.value.strip()
    for keyword in node.keywords:
        if keyword.arg in {"name", "tool_name"}:
            value = keyword.value
            if isinstance(value, ast.Constant) and isinstance(value.value, str):
                return value.value.strip()
    return ""


def _first_doc_sentence(value: str) -> str:
    text = " ".join(value.strip().split())
    if not text:
        return ""
    for mark in ("。", "！", "？", ".", "!", "?"):
        index = text.find(mark)
        if index >= 0:
            return text[: index + 1]
    return text[:200]


# 由 host 在执行时注入、不应暴露给智能体的参数：
# - 注解含 InjectedToolArg（LangChain 约定）
# - 固定注入名（_invoke_skill_tool 的 injections）
_INJECTED_ARG_NAMES = frozenset({"session_dir", "skill_state_dir"})


def _is_injected_arg(arg: ast.arg) -> bool:
    if arg.arg in _INJECTED_ARG_NAMES:
        return True
    if arg.annotation is not None and "InjectedToolArg" in ast.unparse(arg.annotation):
        return True
    return False


def _signature_schema(node: ast.FunctionDef | ast.AsyncFunctionDef) -> dict[str, Any]:
    args = list(node.args.posonlyargs) + list(node.args.args)
    defaults = [None] * (len(args) - len(node.args.defaults)) + list(node.args.defaults)
    properties: dict[str, Any] = {}
    required: list[str] = []
    for arg, default in zip(args, defaults, strict=True):
        if arg.arg in {"self", "cls"} or _is_injected_arg(arg):
            continue
        properties[arg.arg] = _arg_schema(arg, default)
        if default is None:
            required.append(arg.arg)
    if node.args.vararg is not None:
        properties[node.args.vararg.arg] = {"type": "array"}
    if node.args.kwarg is not None:
        properties[node.args.kwarg.arg] = {"type": "object"}
    payload: dict[str, Any] = {"type": "object", "properties": properties}
    if required:
        payload["required"] = required
    return payload


def _arg_schema(arg: ast.arg, default: ast.AST | None) -> dict[str, Any]:
    schema = _annotation_schema(arg.annotation)
    if default is not None:
        try:
            schema["default"] = ast.literal_eval(default)
        except Exception:
            pass
    return schema


def _annotation_schema(annotation: ast.AST | None) -> dict[str, Any]:
    if annotation is None:
        return {}
    text = ast.unparse(annotation)
    lowered = text.lower()
    if lowered in {"str", "string"}:
        return {"type": "string"}
    if lowered in {"int", "integer"}:
        return {"type": "integer"}
    if lowered == "float":
        return {"type": "number"}
    if lowered == "bool":
        return {"type": "boolean"}
    if lowered.startswith(("list", "tuple", "set", "sequence")):
        return {"type": "array", "description": text}
    if lowered.startswith(("dict", "mapping")):
        return {"type": "object", "description": text}
    return {"description": text}
