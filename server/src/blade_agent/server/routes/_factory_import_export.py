"""Import/export helpers for software factory projects."""

from __future__ import annotations

import io
import json
import logging
import os
import shutil
import urllib.parse
import zipfile
from dataclasses import asdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from fastapi import HTTPException, UploadFile
from starlette.responses import StreamingResponse

from blade_agent.host.sessions import TemplateId
from blade_agent.host.software_factory.store import SoftwareFactoryStore
from blade_agent.server.deps import get_vibe_coding_store
from blade_agent.services import vibe_coding as vibe_svc

log = logging.getLogger(__name__)

_IGNORED_DIRS = {"node_modules", ".venv", "__pycache__"}


# ---------------------------------------------------------------------------
# Export
# ---------------------------------------------------------------------------


def build_factory_export_response(
    engine: Any,
    store: SoftwareFactoryStore,
    software_id: int,
    user_id: str,
) -> StreamingResponse:
    record = store.get_for_user(software_id, user_id=user_id)
    if record is None:
        raise HTTPException(404, "Software project not found")

    topics = store.list_topics_for_user(software_id, user_id=user_id)
    shared_files = store.list_shared_files_for_user(software_id, user_id=user_id)

    # 收集所有 session_id
    all_session_ids: set[str] = set()
    if record.issue_session_id:
        all_session_ids.add(record.issue_session_id)
    for tm in record.topic_modules:
        if tm.session_id:
            all_session_ids.add(tm.session_id)

    meta: dict[str, Any] = {
        "version": 1,
        "exported_at": datetime.now(timezone.utc).isoformat(),
        "software": {
            "name": record.name,
            "description": record.description,
            "issue_session_id": record.issue_session_id,
            "created_at": record.created_at,
            "updated_at": record.updated_at,
        },
        "topics": [
            {
                "topic_key": t.topic_key,
                "title": t.title,
                "description": t.description,
                "order_index": t.order_index,
            }
            for t in topics
        ],
        "topic_modules": [
            {
                "topic_key": tm.topic_key,
                "module_key": tm.module_key,
                "module_name": tm.module_name,
                "required": tm.required,
                "enabled": tm.enabled,
                "order_index": tm.order_index,
                "session_id": tm.session_id,
                "sub_key": tm.sub_key,
                "label": tm.label,
                "opt": tm.opt,
                "assignee_name": tm.assignee_name,
                "assignee_type": tm.assignee_type,
                "timeline_json": tm.timeline_json,
            }
            for tm in record.topic_modules
        ],
        "shared_files": [
            {
                "module_key": sf.module_key,
                "module_name": sf.module_name,
                "session_id": sf.session_id,
                "file_path": sf.file_path,
                "file_name": sf.file_name,
            }
            for sf in shared_files
        ],
        "session_ids": sorted(all_session_ids),
    }

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("meta.json", json.dumps(meta, ensure_ascii=False, indent=2))

        # .share 目录
        share_dir = store.factory_share_dir(software_id)
        if share_dir.is_dir():
            for fp in sorted(share_dir.rglob("*")):
                if _IGNORED_DIRS.intersection(fp.relative_to(share_dir).parts):
                    continue
                if fp.is_file():
                    zf.write(fp, f".share/{fp.relative_to(share_dir)}")

        # 各 session 目录
        for sid in sorted(all_session_ids):
            try:
                session_root = engine.get_session_sandbox(sid).parent
            except Exception:
                log.warning("export: session %s sandbox not found, skipping", sid)
                continue
            if not session_root.is_dir():
                continue
            for fp in sorted(session_root.rglob("*")):
                rel = fp.relative_to(session_root)
                if _IGNORED_DIRS.intersection(rel.parts):
                    continue
                if fp.is_file():
                    zf.write(fp, f"sessions/{sid}/{rel}")
            # session metadata
            session_info = engine.get_session(sid)
            session_meta: dict[str, Any] = {}
            if session_info:
                session_meta["template_id"] = session_info.template_id
                session_meta["solution_id"] = session_info.solution_id
                session_meta["biz_role_id"] = getattr(session_info, "biz_role_id", None)
            if session_info and session_info.template_id == TemplateId.VIBE_CODING:
                vibe_config = get_vibe_coding_store().get(sid)
                if vibe_config:
                    cfg = asdict(vibe_config)
                    cfg.pop("session_id", None)
                    session_meta["vibe_coding_config"] = cfg
            zf.writestr(
                f"sessions/{sid}/session_metadata.json",
                json.dumps(session_meta, ensure_ascii=False, indent=2),
            )

    buf.seek(0)
    raw_name = record.name or f"factory-{software_id}"
    safe_name = raw_name.encode("ascii", "replace").decode("ascii") + ".zip"
    utf8_name = urllib.parse.quote(raw_name + ".zip")
    return StreamingResponse(
        buf,
        media_type="application/zip",
        headers={
            "Content-Disposition": (
                f'attachment; filename="{safe_name}"; '
                f"filename*=UTF-8''{utf8_name}"
            ),
        },
    )


# ---------------------------------------------------------------------------
# Import
# ---------------------------------------------------------------------------


def import_factory_archive(
    engine: Any,
    store: SoftwareFactoryStore,
    file: UploadFile,
    user_id: str,
) -> dict[str, Any]:
    content = file.file.read()
    try:
        zf = zipfile.ZipFile(io.BytesIO(content))
    except zipfile.BadZipFile as exc:
        raise HTTPException(400, f"无效的 zip 文件: {exc}") from exc

    # 读取 meta.json
    try:
        meta_raw = zf.read("meta.json").decode("utf-8")
        meta = json.loads(meta_raw)
    except (KeyError, json.JSONDecodeError) as exc:
        zf.close()
        raise HTTPException(400, "缺少或无效的 meta.json") from exc

    if meta.get("version") != 1:
        zf.close()
        raise HTTPException(400, f"不支持的导出版本: {meta.get('version')}")

    try:
        return _do_import(engine, store, zf, meta, user_id)
    finally:
        zf.close()


def _do_import(
    engine: Any,
    store: SoftwareFactoryStore,
    zf: zipfile.ZipFile,
    meta: dict[str, Any],
    user_id: str,
) -> dict[str, Any]:
    sw_meta = meta["software"]

    # 1. 创建 software
    sw = store.create(
        user_id=user_id,
        name=sw_meta["name"],
        description=sw_meta.get("description", ""),
    )
    new_software_id = sw.id

    # 2. 导入 topics
    topics_data = [
        (t["topic_key"], t["title"], t.get("description", ""))
        for t in meta.get("topics", [])
    ]
    if topics_data:
        store.replace_topics_for_user(new_software_id, user_id=user_id, topics=topics_data)

    # 3. 导入 sessions，建立 old→new ID 映射
    session_id_map: dict[str, str] = {}
    for old_sid in meta.get("session_ids", []):
        session_prefix = f"sessions/{old_sid}/"
        session_meta = _read_session_metadata(zf, session_prefix)
        template_id = session_meta.get("template_id")
        solution_id = session_meta.get("solution_id")
        biz_role_id = session_meta.get("biz_role_id")
        solution_id, biz_role_id = _normalize_solution_and_role_ids(
            engine,
            solution_id=solution_id,
            biz_role_id=biz_role_id,
        )
        if solution_id and not biz_role_id:
            biz_role_id = _infer_biz_role_id_from_session_setup(zf, session_prefix)

        effective_template = template_id or TemplateId.DEFAULT
        if solution_id:
            effective_template = TemplateId.DEFAULT

        new_sid = engine.create_session(
            sw_meta["name"],
            user_id=user_id,
            template_id=effective_template,
            solution_id=solution_id if solution_id else None,
            biz_role_id=biz_role_id if biz_role_id else None,
        )
        session_id_map[old_sid] = new_sid

        # 解压 session 文件
        new_session_root = engine.get_session_sandbox(new_sid).parent.resolve()
        new_session_root.mkdir(parents=True, exist_ok=True)
        _extract_subtree(zf, session_prefix, new_session_root, skip={"session_metadata.json"})

        # 恢复 vibe_coding 配置
        vibe_cfg = session_meta.get("vibe_coding_config")
        if effective_template == TemplateId.VIBE_CODING and isinstance(vibe_cfg, dict):
            _restore_vibe_coding(new_sid, new_session_root, vibe_cfg)

    # 4. 绑定 issue session
    old_issue_sid = sw_meta.get("issue_session_id")
    if old_issue_sid and old_issue_sid in session_id_map:
        store.bind_issue_session(
            new_software_id,
            user_id=user_id,
            session_id=session_id_map[old_issue_sid],
        )

    # 5. 导入 topic_modules（保留原始 timeline，替换 session_id）
    for tm in meta.get("topic_modules", []):
        old_sid = tm.get("session_id")
        new_sid = session_id_map.get(old_sid) if old_sid else None
        store.import_topic_module(
            new_software_id,
            topic_key=tm["topic_key"],
            module_key=tm["module_key"],
            module_name=tm.get("module_name", ""),
            required=bool(tm.get("required", False)),
            enabled=bool(tm.get("enabled", True)),
            order_index=int(tm.get("order_index", 0)),
            session_id=new_sid,
            sub_key=tm.get("sub_key", "default"),
            label=tm.get("label", ""),
            opt=tm.get("opt", "{}"),
            assignee_name=tm.get("assignee_name"),
            assignee_type=tm.get("assignee_type"),
            timeline_json=tm.get("timeline_json", "[]"),
        )

    # 6. 解压 .share 目录
    share_dir = store.ensure_factory_share_dir(new_software_id)
    _extract_subtree(zf, ".share/", share_dir)

    # 7. 导入 shared_files 记录
    for sf in meta.get("shared_files", []):
        old_sid = sf.get("session_id")
        if not isinstance(old_sid, str) or not old_sid.strip():
            continue
        new_sid = session_id_map.get(old_sid, old_sid)
        store.import_shared_file(
            new_software_id,
            module_key=sf["module_key"],
            module_name=sf.get("module_name", ""),
            session_id=new_sid,
            file_path=sf["file_path"],
            file_name=sf["file_name"],
        )

    return {"software_id": new_software_id, "session_id_map": session_id_map}


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _read_session_metadata(zf: zipfile.ZipFile, prefix: str) -> dict[str, Any]:
    path = f"{prefix}session_metadata.json"
    if path in zf.namelist():
        try:
            return json.loads(zf.read(path).decode("utf-8"))
        except Exception:
            pass
    return {}


def _infer_biz_role_id_from_session_setup(zf: zipfile.ZipFile, prefix: str) -> str | None:
    path = f"{prefix}.blade/session-setup.json"
    if path not in zf.namelist():
        return None
    try:
        payload = json.loads(zf.read(path).decode("utf-8"))
    except Exception:
        return None
    if not isinstance(payload, dict):
        return None
    value = payload.get("biz_role_id")
    if not isinstance(value, str):
        return None
    value = value.strip()
    return value or None


def _normalize_solution_and_role_ids(
    engine: Any,
    *,
    solution_id: Any,
    biz_role_id: Any,
) -> tuple[str | None, str | None]:
    clean_solution_id = solution_id.strip() if isinstance(solution_id, str) and solution_id.strip() else None
    clean_biz_role_id = biz_role_id.strip() if isinstance(biz_role_id, str) and biz_role_id.strip() else None
    if clean_solution_id is None:
        return None, clean_biz_role_id

    solution_registry = getattr(
        engine,
        "solution_registry",
        getattr(engine, "_solution_registry", None),
    )
    if solution_registry is None:
        return clean_solution_id, clean_biz_role_id

    if clean_solution_id in solution_registry:
        return clean_solution_id, clean_biz_role_id

    # 兼容历史导出：有些包把 solution_id 写成了 software_factory 的 issue_role。
    for solution in solution_registry.list_all():
        software_factory_data = (solution.data or {}).get("software_factory")
        if not isinstance(software_factory_data, dict):
            continue
        issue_role = software_factory_data.get("issue_role")
        if isinstance(issue_role, str) and issue_role.strip() == clean_solution_id:
            resolved_role = clean_biz_role_id or clean_solution_id
            return solution.id, resolved_role
        for role in getattr(solution, "roles", ()) or ():
            role_id = getattr(role, "id", None)
            if isinstance(role_id, str) and role_id.strip() == clean_solution_id:
                resolved_role = clean_biz_role_id or clean_solution_id
                return solution.id, resolved_role

    return clean_solution_id, clean_biz_role_id


def _extract_subtree(
    zf: zipfile.ZipFile,
    prefix: str,
    target_dir: Path,
    skip: set[str] | None = None,
) -> None:
    target_resolved = target_dir.resolve()
    for name in zf.namelist():
        if not name.startswith(prefix):
            continue
        rel = name[len(prefix):].replace("\\", "/")
        if not rel or rel.endswith("/"):
            continue
        if skip and rel in skip:
            continue
        if _IGNORED_DIRS.intersection(Path(rel).parts):
            continue
        # 安全检查
        target = (target_resolved / rel).resolve()
        if not str(target).startswith(str(target_resolved)):
            continue
        target.parent.mkdir(parents=True, exist_ok=True)
        tmp_target = target.parent / f".{target.name}.importing"
        try:
            with zf.open(name) as src, open(tmp_target, "wb") as dst:
                shutil.copyfileobj(src, dst)
            os.replace(tmp_target, target)
        except PermissionError as exc:
            tmp_target.unlink(missing_ok=True)
            raise HTTPException(
                500,
                (
                    "导入失败：workspace 目录权限不足，无法写入文件。"
                    "请确保运行服务的用户对目标目录有写权限（例如修复目录归属）"
                ),
            ) from exc


def _restore_vibe_coding(
    session_id: str,
    session_root: Path,
    vibe_cfg: dict[str, Any],
) -> None:
    try:
        coding_template = vibe_cfg.get("coding_template", "basic-app")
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
            debug_service, config.test_port, session_id, coding_template,
        )
        workspace = session_root / "workspace"
        compose_target = workspace if workspace.is_dir() else session_root
        (compose_target / vibe_svc.COMPOSE_FILE).write_text(compose_content, encoding="utf-8")
    except Exception:
        log.warning("restore vibe_coding config failed for session %s", session_id, exc_info=True)
