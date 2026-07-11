"""路径解析、模糊匹配、工作区布局、文件复制等纯 I/O 工具。

无 docx 依赖，仅依赖 stdlib。所有跨模块共享的"路径/文件/JSON 写入"基础设施都集中在这里。
"""

from __future__ import annotations

import hashlib
import json
import re
import shutil
import sys
import unicodedata
from pathlib import Path
from typing import Any

IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".bmp", ".tif", ".tiff"}
DOC_EXTS = (".docx", ".doc", ".pdf")
SKILL_WORKSPACE_NAME = "投标文件生成与编辑"
LEGACY_SKILL_WORKSPACE_NAME = "招标文件生成与编辑"

# 不再写死任何本机演示盘符路径（见 SKILL.md「禁止使用本机固定盘符路径代替用户上传」）。
# 默认空串 → 由各工具从会话 `上传文件` / 工作区自动发现招标文件与资质图片。
DEFAULT_TENDER = ""
DEFAULT_QUALIFICATIONS = ""

# ── 子智能体「完成开关」（显式二元终止信号）────────────────────────────────
# 一次性微任务子智能体（文档整理 / 识图 / 智能填写）写完 output_file 后常常不主动收尾，
# 继续乱调工具或抢跑后续步骤。给它一个**单一、机械、可自检的二元开关**：
#   初始 = 未完成；写入 output_file 即视为完成 → 开关翻转为 已完成；
#   一旦开关 = 已完成 → 立即终止，不再调用任何工具、不再输出任何文字。
# 把「停止」从散落的叮嘱变成一个明确的自检条件，弱指令模型也能照做。
TASK_FLAG_PENDING = "未完成"
TASK_FLAG_DONE = "已完成"


def completion_flag_payload(output_file: str | Path) -> dict[str, str]:
    """放进子任务 JSON 的「完成开关」字段——主/子智能体都能读到的显式终止条件。"""
    return {
        "初始值": TASK_FLAG_PENDING,
        "完成后翻转为": TASK_FLAG_DONE,
        "翻转条件": f"成功写入 output_file（{output_file}）即视为本任务完成",
        "终止规则": (
            f"一旦开关为「{TASK_FLAG_DONE}」，立即结束本次执行："
            "不得再调用任何工具、不得再输出任何文字，把控制权交回主智能体"
        ),
    }


def completion_switch_prompt(output_file: str | Path) -> str:
    """嵌进子智能体提示词的「终止开关」自检段。"""
    return f"""🔁 终止开关（每次准备调用工具前，先做这一步自检）：
- 本任务带一个完成开关，初始为「{TASK_FLAG_PENDING}」。
- 翻转规则：**当你已经成功写入 output_file（{output_file}）后，开关立即翻转为「{TASK_FLAG_DONE}」**。
- 自检动作：每次打算调用工具前，先判断开关状态——
  · 开关 =「{TASK_FLAG_PENDING}」：说明还没写出结果，继续完成 Read / Write。
  · 开关 =「{TASK_FLAG_DONE}」：**立即停止**，不得再调用任何工具、不得再输出任何文字，把控制权交回主智能体。
- 一句话：写完 output_file = 开关翻转为「{TASK_FLAG_DONE}」= 你这次的任务到此结束。"""


def _win_to_posix(raw: str) -> Path:
    value = raw.strip().strip('"').strip("'")
    # 兼容反斜杠与正斜杠两种 Windows 写法（`C:\a\b` 与 `C:/a/b`）。
    match = re.match(r"^([A-Za-z]):[\\/](.*)$", value)
    if match:
        drive, rest = match.group(1), match.group(2).replace("\\", "/")
        # 仅在 WSL/Linux 且存在 /mnt 时把盘符映射成 /mnt/<drive>/…；
        # 原生 Windows 下保留盘符路径，避免把 C:\ 错映射成不存在的 /mnt/c。
        if sys.platform != "win32" and Path("/mnt").is_dir():
            return Path("/mnt") / drive.lower() / rest
        return Path(f"{drive}:\\" + match.group(2))
    return Path(value).expanduser()


def _content_fingerprint(path: Path) -> str:
    """按文件内容算指纹，用于跨来源去重（替代易撞车的 (文件名,大小)）。"""
    try:
        digest = hashlib.md5()
        with path.open("rb") as handle:
            for chunk in iter(lambda: handle.read(1 << 16), b""):
                digest.update(chunk)
        return digest.hexdigest()
    except OSError:
        try:
            return f"{path.name}:{path.stat().st_size}"
        except OSError:
            return path.name


def _path_match_key(value: str) -> str:
    normalized = unicodedata.normalize("NFKC", value)
    normalized = re.sub(r"\s+", "", normalized)
    normalized = normalized.replace("：", ":")
    return normalized.lower()


def _fuzzy_find_in_dir(parent: Path, target_name: str, *, suffixes: tuple[str, ...] | None = None) -> Path | None:
    if not parent.is_dir():
        return None
    target_key = _path_match_key(target_name)
    target_stem_key = _path_match_key(Path(target_name).stem)
    matches: list[Path] = []
    for child in parent.iterdir():
        if child.name.startswith("~$"):
            continue
        if suffixes and child.suffix.lower() not in suffixes:
            continue
        child_key = _path_match_key(child.name)
        child_stem_key = _path_match_key(child.stem)
        if child_key == target_key or child_stem_key == target_stem_key:
            matches.append(child)
    if matches:
        return sorted(matches, key=lambda item: (item.is_dir(), len(item.name), item.name))[0].resolve()
    return None


def _fuzzy_resolve_path(path: Path, *, suffixes: tuple[str, ...] | None = None) -> Path | None:
    if path.exists() and not path.name.startswith("~$"):
        return path.resolve()
    if path.parent.exists():
        return _fuzzy_find_in_dir(path.parent, path.name, suffixes=suffixes)
    parts = path.parts
    if not parts:
        return None
    current = Path(parts[0])
    index = 1
    if not current.exists() and len(parts) > 1:
        current = Path(parts[0], parts[1])
        index = 2
    while index < len(parts) and current.exists():
        next_name = parts[index]
        suffix_filter = suffixes if index == len(parts) - 1 else None
        match = _fuzzy_find_in_dir(current, next_name, suffixes=suffix_filter)
        if match is None:
            return None
        current = match
        index += 1
    return current.resolve() if current.exists() else None


def _candidate_bases(raw: str, search_roots: list[Path] | None) -> list[Path]:
    base = _win_to_posix(raw)
    bases = [base]
    if not base.is_absolute() and search_roots:
        bases.extend(root / base for root in search_roots)
    return bases


def _resolve_input(raw: str, *, kind: str, search_roots: list[Path] | None = None) -> Path:
    raw = (raw or "").strip()
    # raw 为空时不要走字面候选匹配（否则 Path(".") 会把当前目录误当成命中），
    # 直接进入下方按关键词在会话根里自动发现（仅对 tender/template 有意义）。
    if raw:
        bases = _candidate_bases(raw, search_roots)
        candidates: list[Path] = []
        for base in bases:
            candidates.append(base)
            if kind in {"tender", "template"} and not base.suffix:
                candidates.extend(Path(str(base) + ext) for ext in DOC_EXTS)
                parent = base.parent
                if parent.exists():
                    if kind == "template":
                        candidates.extend(parent.glob("*投标*.docx"))
                        candidates.extend(parent.glob("*投标*.doc"))
                    else:
                        candidates.extend(parent.glob("*招标文件*.docx"))
                        candidates.extend(parent.glob("*招标文件*.doc"))
        for candidate in candidates:
            if candidate.exists() and not candidate.name.startswith("~$"):
                return candidate.resolve()
        suffixes = DOC_EXTS if kind in {"tender", "template"} else None
        for candidate in candidates:
            resolved = _fuzzy_resolve_path(candidate, suffixes=suffixes)
            if resolved is not None and not resolved.name.startswith("~$"):
                return resolved
    if search_roots and kind in {"tender", "template"}:
        keyword = "投标" if kind == "template" else "招标文件"
        for root in search_roots:
            if not root.exists():
                continue
            matches = [
                path
                for suffix in DOC_EXTS
                for path in root.rglob(f"*{keyword}*{suffix}")
                if path.is_file() and not path.name.startswith("~$")
            ]
            if matches:
                return sorted(matches, key=lambda item: (len(str(item)), str(item)))[0].resolve()
    raise FileNotFoundError(f"未找到{kind}文件或目录: {raw}")


def _copy_file(src: Path, dst_dir: Path) -> Path:
    dst_dir.mkdir(parents=True, exist_ok=True)
    dst = dst_dir / src.name
    if src.resolve() != dst.resolve():
        shutil.copy2(src, dst)
    return dst


def _copy_file_unique(src: Path, dst_dir: Path) -> Path:
    dst_dir.mkdir(parents=True, exist_ok=True)
    dst = dst_dir / src.name
    if src.resolve() == dst.resolve():
        return dst
    if not dst.exists():
        shutil.copy2(src, dst)
        return dst
    stem = src.stem
    suffix = src.suffix
    for index in range(2, 1000):
        candidate = dst_dir / f"{stem}-{index}{suffix}"
        if not candidate.exists():
            shutil.copy2(src, candidate)
            return candidate
    raise FileExistsError(f"无法为文件生成唯一名称: {src}")


def _skill_workspace(session_dir: Path, *, prefer_existing: bool = True) -> Path:
    if prefer_existing:
        current = session_dir / SKILL_WORKSPACE_NAME
        if current.exists():
            return current
        legacy = session_dir / LEGACY_SKILL_WORKSPACE_NAME
        if legacy.exists():
            return legacy
    return session_dir / SKILL_WORKSPACE_NAME


def _is_inside(path: Path, parent: Path) -> bool:
    try:
        path.resolve().relative_to(parent.resolve())
        return True
    except ValueError:
        return False


def _uploaded_image_sources(session_dir: Path) -> list[Path]:
    skill_dir = _skill_workspace(session_dir, prefer_existing=False)
    images: list[Path] = []
    for path in sorted(session_dir.rglob("*")):
        if not path.is_file() or path.suffix.lower() not in IMAGE_EXTS:
            continue
        if _is_inside(path, skill_dir):
            continue
        if ".blade" in path.parts or ".agent" in path.parts:
            continue
        images.append(path)
    return images


def _image_payload(path: Path, base_dir: Path) -> dict[str, Any]:
    stat = path.stat()
    return {
        "name": path.name,
        "path": str(path),
        "relative_path": str(path.relative_to(base_dir)),
        "size_bytes": stat.st_size,
    }


def _write_json(path: Path, payload: Any) -> None:
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")


def _strip_persisted_child_image_parts(session_dir: Path) -> int:
    """删除已落盘 session.jsonl 中子智能体的图片消息，避免主对话回放时再次加载。"""
    history = session_dir.parent / ".blade" / "history" / "session.jsonl"
    if not history.is_file():
        return 0
    removed = 0
    output_lines: list[str] = []
    try:
        lines = history.read_text(encoding="utf-8", errors="ignore").splitlines()
    except OSError:
        return 0
    for line in lines:
        try:
            entry = json.loads(line)
        except json.JSONDecodeError:
            output_lines.append(line)
            continue
        message = entry.get("message") if isinstance(entry, dict) else None
        content = message.get("content") if isinstance(message, dict) else None
        if (
            isinstance(content, list)
            and str(entry.get("loop_name", "")).startswith("agent:")
            and message.get("role") == "tool"
        ):
            text_parts: list[str] = []
            image_count = 0
            for part in content:
                if isinstance(part, dict) and part.get("type") in {"image_url", "image"}:
                    image_count += 1
                elif isinstance(part, dict) and part.get("type") == "text":
                    text_parts.append(str(part.get("text", "")))
                else:
                    text_parts.append(str(part))
            if image_count:
                removed += image_count
                message["content"] = "\n".join(
                    [
                        *(part for part in text_parts if part.strip()),
                        f"[已移除 {image_count} 个子智能体图片内容；结构化识别结果见 图片识别/*.md]",
                    ]
                )
        output_lines.append(json.dumps(entry, ensure_ascii=False))
    if removed:
        history.write_text("\n".join(output_lines) + "\n", encoding="utf-8")
    return removed
