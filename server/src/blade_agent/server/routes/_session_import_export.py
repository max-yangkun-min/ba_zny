"""Import/export helpers for session routes."""

from __future__ import annotations

import io
import json
import re
import shutil
import urllib.parse
import zipfile
from collections.abc import Iterator
from dataclasses import asdict
from pathlib import Path
from typing import Any

from fastapi import HTTPException, UploadFile
from starlette.responses import StreamingResponse

from blade_agent.host.sessions import TemplateId
from blade_agent.services import vibe_coding as vibe_svc
from blade_agent.server.deps import get_vibe_coding_store

_EXPORT_IGNORED_DIRS = {"node_modules", ".venv", "__pycache__"}
_SKILL_FRONTMATTER_RE = re.compile(r"^---\s*\n(.*?)\n---", re.DOTALL)

# 这些扩展名的内容本身已是压缩格式，再做 DEFLATE 几乎不省体积却很烧 CPU
# （比如 844MB 的 mp4 不能重新压缩），打包时直接 ZIP_STORED 存储。
_STORED_EXTENSIONS = {
    ".mp4", ".webm", ".mov", ".mkv", ".avi", ".wmv", ".flv", ".m4v", ".ogv",
    ".mp3", ".wav", ".flac", ".m4a", ".aac", ".ogg", ".oga",
    ".jpg", ".jpeg", ".png", ".gif", ".webp", ".heic",
    ".zip", ".gz", ".xz", ".bz2", ".7z", ".rar", ".pdf",
}

class _ZipStreamBuffer:
    """zipfile 把字节 write() 到这里；生成器每次 drain() 取走后清空。

    不持有整个 zip——每写入一小段就被生成器 yield 出去，内存占用恒定，
    不会因为 1.3GB 的会话把内存或磁盘撑爆。
    """

    def __init__(self) -> None:
        self._chunks: list[bytes] = []

    def write(self, data: bytes) -> int:
        self._chunks.append(bytes(data))
        return len(data)

    def flush(self) -> None:  # zipfile 关闭时会调用
        pass

    def close(self) -> None:  # 满足 zipfile 的 _ZipWritable 协议；字节由 drain 取走
        pass

    def drain(self) -> bytes:
        if not self._chunks:
            return b""
        data = b"".join(self._chunks)
        self._chunks.clear()
        return data


def _iter_session_export_zip(
    session_root: Path, root_name: str, metadata: dict[str, Any]
) -> Iterator[bytes]:
    """边打包边产出 zip 字节流。

    用 zf.open(zinfo, "w") 拿到单个条目的写入流，自己按块读源文件、写一块产出一块，
    内存占用恒定；响应头能立即发出，浏览器点击后马上弹下载，不用干等整包打完。
    """
    buf = _ZipStreamBuffer()
    read_chunk = 1024 * 256
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        for file_path in sorted(session_root.rglob("*")):
            rel = file_path.relative_to(session_root)
            if _EXPORT_IGNORED_DIRS.intersection(rel.parts):
                continue
            if not file_path.is_file():
                continue
            try:
                src = file_path.open("rb")
            except (FileNotFoundError, PermissionError):
                # 文件在打包期间被会话改动删除/锁定——跳过，导出不应整体失败
                continue
            zinfo = zipfile.ZipInfo.from_file(file_path, f"{root_name}/{rel}")
            zinfo.compress_type = (
                zipfile.ZIP_STORED
                if file_path.suffix.lower() in _STORED_EXTENSIONS
                else zipfile.ZIP_DEFLATED
            )
            try:
                with zf.open(zinfo, "w") as dest:
                    while True:
                        block = src.read(read_chunk)
                        if not block:
                            break
                        dest.write(block)
                        chunk = buf.drain()
                        if chunk:
                            yield chunk
            finally:
                src.close()
            chunk = buf.drain()
            if chunk:
                yield chunk

        zf.writestr(
            f"{root_name}/session_metadata.json",
            json.dumps(metadata, ensure_ascii=False, indent=2),
        )
    # ZipFile 关闭时写出中央目录，最后一并产出
    yield buf.drain()


def build_session_export_response(engine, session_id: str) -> StreamingResponse:
    session_root = engine.get_session_sandbox(session_id).parent
    session_info = engine.get_session(session_id)
    root_name = session_id

    metadata: dict[str, Any] = {}
    if session_info:
        metadata["intent"] = session_info.intent
        metadata["template_id"] = session_info.template_id
        metadata["solution_id"] = session_info.solution_id
        metadata["biz_role_id"] = getattr(session_info, "biz_role_id", None)
    if session_info and session_info.template_id == TemplateId.VIBE_CODING:
        vibe_config = get_vibe_coding_store().get(session_id)
        if vibe_config:
            cfg = asdict(vibe_config)
            cfg.pop("session_id", None)
            metadata["vibe_coding_config"] = cfg

    raw_name = (session_info.intent if session_info else None) or session_id
    safe_name = raw_name.encode("ascii", "replace").decode("ascii") + ".zip"
    utf8_name = urllib.parse.quote(raw_name + ".zip")
    return StreamingResponse(
        _iter_session_export_zip(session_root, root_name, metadata),
        media_type="application/zip",
        headers={
            "Content-Disposition": (
                f'attachment; filename="{safe_name}"; '
                f"filename*=UTF-8''{utf8_name}"
            ),
        },
    )


def preview_session_import(file: UploadFile) -> dict[str, Any]:
    content = file.file.read()
    try:
        zf = zipfile.ZipFile(io.BytesIO(content))
    except zipfile.BadZipFile as exc:
        raise HTTPException(400, f"无效的 zip 文件: {exc}") from exc

    try:
        prefix = _zip_strip_prefix(zf)
        user_messages = _extract_user_messages_from_zip(zf, prefix)
        skills = _extract_skills_from_zip(zf, prefix)
        scenario = _extract_scenario_from_zip(zf, prefix)
    finally:
        zf.close()

    return {
        "user_messages": user_messages,
        "turn_count": len(user_messages),
        "skills": skills,
        "scenario": scenario,
    }


def import_session_archive(
    engine,
    file: UploadFile,
    name: str,
    user_id: str,
    solution_id: str | None = None,
) -> dict[str, str]:
    content = file.file.read()
    try:
        zf = zipfile.ZipFile(io.BytesIO(content))
    except zipfile.BadZipFile as exc:
        raise HTTPException(400, f"无效的 zip 文件: {exc}") from exc
    try:
        return _import_session_zip_file(
            engine,
            zf,
            name=name,
            user_id=user_id,
            solution_id=solution_id,
        )
    except Exception:
        zf.close()
        raise


def import_session_zip(
    engine,
    zip_path: Path,
    *,
    user_id: str,
    name: str | None = None,
    solution_id: str | None = None,
) -> dict[str, str]:
    try:
        zf = zipfile.ZipFile(zip_path)
    except zipfile.BadZipFile as exc:
        raise HTTPException(400, f"无效的 zip 文件: {exc}") from exc
    try:
        return _import_session_zip_file(
            engine,
            zf,
            name=name,
            user_id=user_id,
            solution_id=solution_id,
        )
    except Exception:
        zf.close()
        raise


def _import_session_zip_file(
    engine,
    zf: zipfile.ZipFile,
    *,
    name: str | None,
    user_id: str,
    solution_id: str | None = None,
) -> dict[str, str]:
    all_names = zf.namelist()
    top_dirs = {Path(n).parts[0] for n in all_names if len(Path(n).parts) > 1}
    strip_prefix = list(top_dirs)[0] + "/" if len(top_dirs) == 1 else ""

    metadata: dict[str, Any] = {}
    metadata_path = f"{strip_prefix}session_metadata.json"
    if metadata_path in all_names:
        try:
            metadata = json.loads(zf.read(metadata_path).decode("utf-8"))
        except Exception:
            pass

    metadata_solution_id = metadata.get("solution_id")
    imported_solution_id = solution_id or (
        metadata_solution_id if isinstance(metadata_solution_id, str) else None
    )
    metadata_biz_role_id = metadata.get("biz_role_id")
    imported_biz_role_id = (
        metadata_biz_role_id
        if isinstance(metadata_biz_role_id, str)
        and imported_solution_id is not None
        and (solution_id is None or solution_id == metadata_solution_id)
        else None
    )
    template_id = None if imported_solution_id else metadata.get("template_id")
    metadata_intent = metadata.get("intent")
    imported_name = name if name is not None else metadata_intent
    session_id = engine.create_session(
        imported_name if isinstance(imported_name, str) else "",
        user_id=user_id,
        template_id=template_id or TemplateId.DEFAULT,
        solution_id=imported_solution_id,
        biz_role_id=imported_biz_role_id,
    )

    session_root = engine.get_session_sandbox(session_id).parent.resolve()
    session_root.mkdir(parents=True, exist_ok=True)

    try:
        for member in all_names:
            rel = member[len(strip_prefix):] if strip_prefix and member.startswith(strip_prefix) else member
            rel = rel.replace("\\", "/")
            if not rel or rel.endswith("/"):
                continue
            if rel == "session_metadata.json":
                continue
            if _EXPORT_IGNORED_DIRS.intersection(Path(rel).parts):
                continue
            target = _resolve_import_target(session_root, rel)
            target.parent.mkdir(parents=True, exist_ok=True)
            with zf.open(member) as src, open(target, "wb") as dst:
                shutil.copyfileobj(src, dst)
    except Exception as exc:
        raise HTTPException(500, f"解压失败: {exc}") from exc
    finally:
        zf.close()

    vibe_cfg = metadata.get("vibe_coding_config")
    if template_id == TemplateId.VIBE_CODING and isinstance(vibe_cfg, dict):
        try:
            coding_template = vibe_cfg.get("coding_template", "")
            debug_service = f"{vibe_svc.DEBUG_SERVICE_PREFIX}-{session_id}"
            config = get_vibe_coding_store().create(
                session_id=session_id,
                name=vibe_cfg.get("name", ""),
                coding_template=coding_template,
                test_port=None,
                deploy_port=vibe_cfg.get("deploy_port"),
                deploy_version=vibe_cfg.get("deploy_version"),
                max_version=vibe_cfg.get("max_version"),
                test_service=debug_service,
                deploy_service=vibe_cfg.get("deploy_service"),
            )
            compose_content = vibe_svc.generate_debug_compose_content(
                debug_service,
                config.test_port,
                session_id,
                coding_template,
            )
            (session_root / vibe_svc.COMPOSE_FILE).write_text(compose_content, encoding="utf-8")
        except Exception:
            pass

    return {"session_id": session_id}


def _zip_strip_prefix(zf: zipfile.ZipFile) -> str:
    all_names = zf.namelist()
    top_dirs = {Path(n).parts[0] for n in all_names if len(Path(n).parts) > 1}
    if len(top_dirs) == 1:
        return top_dirs.pop() + "/"
    return ""


def _zip_rel(name: str, prefix: str) -> str:
    rel = name[len(prefix):] if prefix and name.startswith(prefix) else name
    return rel.replace("\\", "/")


def _resolve_import_target(session_root: Path, rel: str) -> Path:
    normalized_rel = rel.replace("\\", "/")
    rel_path = Path(normalized_rel)
    if rel_path.is_absolute():
        raise HTTPException(400, "zip 包含非法路径")

    session_root_resolved = session_root.resolve()
    target = (session_root_resolved / rel_path).resolve()
    try:
        target.relative_to(session_root_resolved)
    except ValueError as exc:
        raise HTTPException(400, "zip 包含非法路径") from exc
    return target


def _extract_user_messages_from_zip(zf: zipfile.ZipFile, prefix: str) -> list[str]:
    jsonl_content: str | None = None
    for name in zf.namelist():
        rel = _zip_rel(name, prefix)
        if rel.endswith(".blade/history/session.jsonl"):
            jsonl_content = zf.read(name).decode("utf-8", errors="replace")
            break
    if jsonl_content is None:
        return []

    messages: list[str] = []
    for line in jsonl_content.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            entry = json.loads(line)
        except json.JSONDecodeError:
            continue
        if entry.get("kind") != "message":
            continue
        msg = entry.get("message", {})
        if not isinstance(msg, dict) or msg.get("role") != "user":
            continue
        content = msg.get("content", "")
        if isinstance(content, str):
            text = content.strip()
        elif isinstance(content, list):
            text = "".join(
                p.get("text", "")
                for p in content
                if isinstance(p, dict) and p.get("type") == "text"
            ).strip()
        else:
            text = ""
        if text:
            messages.append(text[:200] + ("..." if len(text) > 200 else ""))
    return messages


def _extract_skills_from_zip(zf: zipfile.ZipFile, prefix: str) -> list[dict[str, str]]:
    skills: list[dict[str, str]] = []
    seen_paths: set[str] = set()
    for name in zf.namelist():
        rel = _zip_rel(name, prefix)
        if not rel.endswith("SKILL.md"):
            continue
        if "workspace/.agents/skills/" not in rel:
            continue
        if rel in seen_paths:
            continue
        seen_paths.add(rel)
        try:
            raw = zf.read(name).decode("utf-8", errors="replace")
        except Exception:
            continue
        match = _SKILL_FRONTMATTER_RE.match(raw)
        if not match:
            continue
        skill_name = ""
        skill_desc = ""
        for fm_line in match.group(1).splitlines():
            if fm_line.startswith("name:"):
                skill_name = fm_line[5:].strip()
            elif fm_line.startswith("description:"):
                skill_desc = fm_line[12:].strip()
        if skill_name:
            idx = rel.find("workspace/.agents/skills/")
            skill_path = (
                rel[idx + len("workspace/.agents/skills/"):].rsplit("/SKILL.md", 1)[0]
                if idx >= 0
                else ""
            )
            skills.append(
                {
                    "name": skill_name,
                    "description": skill_desc[:200] if skill_desc else "",
                    "path": skill_path,
                }
            )
    return skills


def _extract_scenario_from_zip(zf: zipfile.ZipFile, prefix: str) -> dict[str, Any] | None:
    for name in zf.namelist():
        rel = _zip_rel(name, prefix)
        if rel.endswith("workspace/.agent/scenario/config.json"):
            try:
                raw = zf.read(name).decode("utf-8", errors="replace")
                return json.loads(raw)
            except Exception:
                return None
    return None
