"""Software factory homepage routes."""

from __future__ import annotations

import json
from pathlib import Path

from fastapi import APIRouter, Depends, File, HTTPException, UploadFile
from pydantic import BaseModel, Field

from blade_agent.host.sessions import TemplateId
from blade_agent.server.deps import (
    get_current_user_id,
    get_current_user_id_with_query_token,
    get_software_factory_store,
    get_user_db,
)
from blade_agent.server.deps import get_engine
from blade_agent.server.routes._factory_import_export import (
    build_factory_export_response,
    import_factory_archive,
)

router = APIRouter(prefix="/api/software-factory", tags=["software-factory"])
MAX_UPLOAD_FILE_SIZE = 100 * 1024 * 1024


class SoftwareFactoryTopicModuleResponse(BaseModel):
    software_id: int
    topic_key: str
    topic_title: str
    topic_description: str
    module_key: str
    module_name: str
    required: bool
    enabled: bool
    order_index: int
    session_id: str | None
    sub_key: str = "default"
    label: str = ""
    opt: str = "{}"
    assignee_name: str | None
    assignee_type: str | None
    timeline_json: str
    created_at: str
    updated_at: str


class SoftwareFactoryModuleBlueprintResponse(BaseModel):
    key: str
    name: str
    required: bool
    order_index: int


class SoftwareFactorySoftwareResponse(BaseModel):
    id: int
    name: str
    description: str
    issue_session_id: str | None
    created_at: str
    updated_at: str
    module_blueprints: list[SoftwareFactoryModuleBlueprintResponse] = Field(default_factory=list)
    topic_modules: list[SoftwareFactoryTopicModuleResponse] = Field(default_factory=list)


def _software_factory_issue_setup() -> tuple[str, str]:
    engine = get_engine()
    solution_registry = getattr(
        engine,
        "solution_registry",
        getattr(engine, "_solution_registry", None),
    )
    if solution_registry is None:
        raise HTTPException(500, "Solution registry is not available")
    matches: list[tuple[str, str]] = []
    for solution in solution_registry.list_all():
        software_factory_data = (solution.data or {}).get("software_factory")
        if not isinstance(software_factory_data, dict):
            continue
        issue_role = software_factory_data.get("issue_role")
        if isinstance(issue_role, str) and issue_role.strip():
            matches.append((solution.id, issue_role.strip()))
    if len(matches) == 1:
        return matches[0]
    if len(matches) > 1:
        raise HTTPException(500, "Multiple software factory solution setups are available")
    raise HTTPException(500, "Software factory solution setup is not available")


def _software_factory_module_blueprints() -> list[SoftwareFactoryModuleBlueprintResponse]:
    engine = get_engine()
    solution_registry = getattr(
        engine,
        "solution_registry",
        getattr(engine, "_solution_registry", None),
    )
    if solution_registry is None:
        raise HTTPException(500, "Solution registry is not available")
    matches: list[list[SoftwareFactoryModuleBlueprintResponse]] = []
    for solution in solution_registry.list_all():
        software_factory_data = (solution.data or {}).get("software_factory")
        if not isinstance(software_factory_data, dict):
            continue
        raw_blueprints = software_factory_data.get("module_blueprints")
        if not isinstance(raw_blueprints, list):
            continue
        blueprints: list[SoftwareFactoryModuleBlueprintResponse] = []
        for item in raw_blueprints:
            if not isinstance(item, dict):
                continue
            key = item.get("key")
            name = item.get("name")
            required = item.get("required")
            order_index = item.get("order_index")
            if (
                isinstance(key, str)
                and key.strip()
                and isinstance(name, str)
                and name.strip()
                and isinstance(required, bool)
                and isinstance(order_index, int)
                and not isinstance(order_index, bool)
            ):
                blueprints.append(
                    SoftwareFactoryModuleBlueprintResponse(
                        key=key.strip(),
                        name=name.strip(),
                        required=required,
                        order_index=order_index,
                    )
                )
        if blueprints:
            matches.append(blueprints)
    if len(matches) == 1:
        return matches[0]
    if len(matches) > 1:
        raise HTTPException(500, "Multiple software factory module blueprint setups are available")
    raise HTTPException(500, "Software factory module blueprint setup is not available")


def _ensure_software_factory_module_role_available(user_id: str) -> tuple[str, str]:
    solution_id, biz_role_id = _software_factory_issue_setup()
    whitelist = get_user_db().get_biz_role_whitelist(user_id, solution_id)
    if whitelist is not None and biz_role_id not in set(whitelist):
        raise HTTPException(403, "BizRole is not available for this user")
    return solution_id, biz_role_id


class CreateSoftwareFactorySoftwareRequest(BaseModel):
    name: str = Field(..., min_length=1, max_length=128)
    description: str = Field(default="", max_length=2000)


class BindSoftwareFactoryTopicModuleSessionRequest(BaseModel):
    session_id: str = Field(..., min_length=1, max_length=128)
    assignee_name: str | None = Field(default=None, max_length=128)
    assignee_type: str | None = Field(default=None, max_length=32)


class UpdateModuleStatusRequest(BaseModel):
    sub_key: str = Field(default="default", max_length=64)


class SoftwareFactorySharedFileResponse(BaseModel):
    id: int
    software_id: int
    module_key: str
    module_name: str
    session_id: str
    file_path: str
    file_name: str
    created_at: str
    updated_at: str


class CreateSoftwareFactorySharedFileRequest(BaseModel):
    module_key: str = Field(..., min_length=1, max_length=128)
    session_id: str = Field(..., min_length=1, max_length=128)
    file_path: str = Field(..., min_length=1, max_length=2000)
    file_name: str = Field(default="", max_length=256)

class SoftwareFactoryTopicResponse(BaseModel):
    id: int
    software_id: int
    topic_key: str
    title: str
    description: str
    order_index: int
    created_at: str
    updated_at: str


class ReplaceSoftwareFactoryTopicsRequest(BaseModel):
    topics: list[dict[str, str]] = Field(default_factory=list)


def _to_response(record) -> SoftwareFactorySoftwareResponse:
    return SoftwareFactorySoftwareResponse(
        id=record.id,
        name=record.name,
        description=record.description,
        issue_session_id=record.issue_session_id,
        created_at=record.created_at,
        updated_at=record.updated_at,
        module_blueprints=_software_factory_module_blueprints(),
        topic_modules=[
            SoftwareFactoryTopicModuleResponse(
                software_id=item.software_id,
                topic_key=item.topic_key,
                topic_title=item.topic_title,
                topic_description=item.topic_description,
                module_key=item.module_key,
                module_name=item.module_name,
                required=item.required,
                enabled=item.enabled,
                order_index=item.order_index,
                session_id=item.session_id,
                sub_key=item.sub_key,
                label=item.label,
                opt=item.opt,
                assignee_name=item.assignee_name,
                assignee_type=item.assignee_type,
                timeline_json=item.timeline_json,
                created_at=item.created_at,
                updated_at=item.updated_at,
            )
            for item in record.topic_modules
        ],
    )

def _to_shared_file_response(record) -> SoftwareFactorySharedFileResponse:
    return SoftwareFactorySharedFileResponse(
        id=record.id,
        software_id=record.software_id,
        module_key=record.module_key,
        module_name=record.module_name,
        session_id=record.session_id,
        file_path=record.file_path,
        file_name=record.file_name,
        created_at=record.created_at,
        updated_at=record.updated_at,
    )

def _to_topic_response(record) -> SoftwareFactoryTopicResponse:
    return SoftwareFactoryTopicResponse(
        id=record.id,
        software_id=record.software_id,
        topic_key=record.topic_key,
        title=record.title,
        description=record.description,
        order_index=record.order_index,
        created_at=record.created_at,
        updated_at=record.updated_at,
    )


@router.get("/software", response_model=list[SoftwareFactorySoftwareResponse])
def list_software_factory_software(user_id: str = Depends(get_current_user_id)):
    store = get_software_factory_store()
    records = store.list_for_user(user_id)
    return [_to_response(record) for record in records]


@router.get("/software/{software_id}", response_model=SoftwareFactorySoftwareResponse)
def get_software_factory_software(
    software_id: int,
    user_id: str = Depends(get_current_user_id),
):
    store = get_software_factory_store()
    record = store.get_for_user(software_id, user_id=user_id)
    if record is None:
        raise HTTPException(404, "Software project not found")
    return _to_response(record)


class UpdateSoftwareFactorySoftwareRequest(BaseModel):
    name: str | None = Field(default=None, max_length=128)
    description: str | None = Field(default=None, max_length=2000)


@router.patch("/software/{software_id}", response_model=SoftwareFactorySoftwareResponse)
def update_software_factory_software(
    software_id: int,
    body: UpdateSoftwareFactorySoftwareRequest,
    user_id: str = Depends(get_current_user_id),
):
    store = get_software_factory_store()
    updated = store.update_for_user(
        software_id, user_id=user_id,
        name=body.name.strip() if body.name is not None else None,
        description=body.description.strip() if body.description is not None else None,
    )
    if not updated:
        raise HTTPException(404, "Software project not found")
    record = store.get_for_user(software_id, user_id=user_id)
    if record is None:
        raise HTTPException(404, "Software project not found")
    return _to_response(record)


@router.delete("/software/{software_id}")
def delete_software_factory_software(
    software_id: int,
    user_id: str = Depends(get_current_user_id),
):
    store = get_software_factory_store()
    deleted = store.delete_for_user(software_id, user_id=user_id)
    if not deleted:
        raise HTTPException(404, "Software project not found")
    return {"ok": True}


@router.post("/software", response_model=SoftwareFactorySoftwareResponse)
def create_software_factory_software(
    body: CreateSoftwareFactorySoftwareRequest,
    user_id: str = Depends(get_current_user_id),
):
    store = get_software_factory_store()
    record = store.create(
        user_id=user_id,
        name=body.name.strip(),
        description=body.description.strip(),
    )
    return _to_response(record)


@router.get("/software/{software_id}/export")
def export_factory_project(
    software_id: int,
    user_id: str = Depends(get_current_user_id_with_query_token),
):
    """将整个 factory 项目打包为 zip 导出。"""
    store = get_software_factory_store()
    engine = get_engine()
    return build_factory_export_response(engine, store, software_id, user_id)


@router.post("/software/import")
def import_factory_project(
    file: UploadFile = File(...),
    user_id: str = Depends(get_current_user_id),
):
    """从导出的 zip 创建新 factory 项目。"""
    store = get_software_factory_store()
    engine = get_engine()
    return import_factory_archive(engine, store, file, user_id)


@router.post("/software/{software_id}/upload-documents")
async def upload_software_factory_documents(
    software_id: int,
    files: list[UploadFile] | None = File(default=None),
    user_id: str = Depends(get_current_user_id),
):
    if not files:
        raise HTTPException(400, "No files uploaded")
    store = get_software_factory_store()
    engine = get_engine()
    record = store.get_for_user(software_id, user_id=user_id)
    if record is None:
        raise HTTPException(404, "Software project not found")
    issue_session_id = record.issue_session_id
    if not issue_session_id:
        solution_id, biz_role_id = _ensure_software_factory_module_role_available(user_id)
        issue_session_id = engine.create_session(
            intent=f"{record.name} - Topic拆分与Issue规划",
            user_id=user_id,
            solution_id=solution_id,
            biz_role_id=biz_role_id,
        )
        store.bind_issue_session(software_id, user_id=user_id, session_id=issue_session_id)

    share_target_dir = store.ensure_factory_share_dir(software_id) / "项目资料"
    share_target_dir.mkdir(parents=True, exist_ok=True)

    uploaded: list[str] = []
    failed: list[str] = []
    for upload in files:
        raw_name = (upload.filename or "").strip()
        safe_name = Path(raw_name).name
        if not safe_name or safe_name in {".", ".."}:
            failed.append(raw_name or "unknown")
            await upload.close()
            continue
        share_target_file = share_target_dir / safe_name
        if share_target_file.exists():
            stem = share_target_file.stem
            suffix = share_target_file.suffix
            index = 1
            while True:
                candidate = share_target_dir / f"{stem}_{index}{suffix}"
                if not candidate.exists():
                    share_target_file = candidate
                    break
                index += 1
        size = 0
        chunks: list[bytes] = []
        try:
            while True:
                chunk = await upload.read(1024 * 1024)
                if not chunk:
                    break
                size += len(chunk)
                if size > MAX_UPLOAD_FILE_SIZE:
                    raise HTTPException(413, f"File too large: {safe_name}")
                chunks.append(chunk)
            with share_target_file.open("wb") as share_fp:
                for chunk in chunks:
                    share_fp.write(chunk)
            uploaded.append(share_target_file.name)
        except HTTPException:
            if share_target_file.exists():
                share_target_file.unlink()
            failed.append(safe_name)
        except Exception:
            if share_target_file.exists():
                share_target_file.unlink()
            failed.append(safe_name)
        finally:
            await upload.close()

    # 同步 factory .share 到 issue session workspace
    session_workspace = engine.session_manager.sandbox_workspace_for_session(issue_session_id)
    store.sync_share_to_session(software_id, session_workspace)

    return {"uploaded": uploaded, "failed": failed}


@router.post("/software/{software_id}/issue-session")
def ensure_software_factory_issue_session(
    software_id: int,
    user_id: str = Depends(get_current_user_id),
):
    store = get_software_factory_store()
    engine = get_engine()
    record = store.get_for_user(software_id, user_id=user_id)
    if record is None:
        raise HTTPException(404, "Software project not found")
    if record.issue_session_id:
        return {"session_id": record.issue_session_id}
    solution_id, biz_role_id = _ensure_software_factory_module_role_available(user_id)
    session_id = engine.create_session(
        intent=f"{record.name} - Topic拆分与Issue规划",
        user_id=user_id,
        solution_id=solution_id,
        biz_role_id=biz_role_id,
    )
    store.bind_issue_session(software_id, user_id=user_id, session_id=session_id)
    return {"session_id": session_id}


@router.post("/software/{software_id}/sync-share")
def sync_software_factory_share(
    software_id: int,
    user_id: str = Depends(get_current_user_id),
):
    """将 factory .share 同步到当前 session 的 .share。"""
    store = get_software_factory_store()
    engine = get_engine()
    record = store.get_for_user(software_id, user_id=user_id)
    if record is None:
        raise HTTPException(404, "Software project not found")

    synced_sessions: list[str] = []
    # 收集所有绑定了 session 的模块
    session_ids: set[str] = set()
    if record.issue_session_id:
        session_ids.add(record.issue_session_id)
    for tm in record.topic_modules:
        if tm.session_id:
            session_ids.add(tm.session_id)

    for sid in session_ids:
        try:
            workspace = engine.session_manager.sandbox_workspace_for_session(sid)
            store.sync_share_to_session(software_id, workspace)
            synced_sessions.append(sid)
        except Exception:
            pass

    return {"synced_sessions": synced_sessions}


@router.patch(
    "/software/{software_id}/topics/{topic_key}/modules/{module_key}/session",
    response_model=SoftwareFactorySoftwareResponse,
)
def bind_software_factory_topic_module_session(
    software_id: int,
    topic_key: str,
    module_key: str,
    body: BindSoftwareFactoryTopicModuleSessionRequest,
    user_id: str = Depends(get_current_user_id),
):
    store = get_software_factory_store()
    engine = get_engine()
    record = store.bind_topic_module_session(
        software_id,
        user_id=user_id,
        topic_key=topic_key,
        module_key=module_key,
        session_id=body.session_id.strip(),
        assignee_name=(body.assignee_name or "").strip() or None,
        assignee_type=(body.assignee_type or "").strip() or None,
    )
    if record is None:
        raise HTTPException(404, "Software project or topic module not found")
    try:
        session_workspace = engine.session_manager.sandbox_workspace_for_session(body.session_id.strip())
        store.ensure_session_share_link(software_id, session_workspace)
    except ValueError as exc:
        code = str(exc)
        if code == "session_share_dir_not_empty":
            raise HTTPException(409, "Session .share directory is not empty") from exc
        if code == "session_share_path_conflict":
            raise HTTPException(409, "Session .share path conflicts with existing file") from exc
        raise HTTPException(500, "Failed to prepare session shared workspace") from exc
    return _to_response(record)


def _to_topic_module_response(record) -> SoftwareFactoryTopicModuleResponse:
    return SoftwareFactoryTopicModuleResponse(
        software_id=record.software_id,
        topic_key=record.topic_key,
        topic_title=record.topic_title,
        topic_description=record.topic_description,
        module_key=record.module_key,
        module_name=record.module_name,
        required=record.required,
        enabled=record.enabled,
        order_index=record.order_index,
        session_id=record.session_id,
        sub_key=record.sub_key,
        label=record.label,
        opt=record.opt,
        assignee_name=record.assignee_name,
        assignee_type=record.assignee_type,
        timeline_json=record.timeline_json,
        created_at=record.created_at,
        updated_at=record.updated_at,
    )


def _handle_status_update(
    software_id: int, topic_key: str, module_key: str,
    body: UpdateModuleStatusRequest, user_id: str, new_status: str,
) -> SoftwareFactoryTopicModuleResponse:
    store = get_software_factory_store()
    try:
        result = store.update_topic_module_status(
            software_id, user_id=user_id,
            topic_key=topic_key, module_key=module_key,
            sub_key=body.sub_key, new_status=new_status,
        )
    except ValueError as exc:
        msg = str(exc)
        if msg.startswith("invalid_transition:"):
            raise HTTPException(409, f"Invalid status transition: {msg}") from exc
        raise HTTPException(400, str(exc)) from exc
    if result is None:
        raise HTTPException(404, "Module not found")
    return _to_topic_module_response(result)


@router.post(
    "/software/{software_id}/topics/{topic_key}/modules/{module_key}/submit-review",
    response_model=SoftwareFactoryTopicModuleResponse,
)
def submit_module_for_review(
    software_id: int, topic_key: str, module_key: str,
    body: UpdateModuleStatusRequest,
    user_id: str = Depends(get_current_user_id),
):
    return _handle_status_update(software_id, topic_key, module_key, body, user_id, "in_review")


@router.post(
    "/software/{software_id}/topics/{topic_key}/modules/{module_key}/complete",
    response_model=SoftwareFactoryTopicModuleResponse,
)
def complete_module(
    software_id: int, topic_key: str, module_key: str,
    body: UpdateModuleStatusRequest,
    user_id: str = Depends(get_current_user_id),
):
    return _handle_status_update(software_id, topic_key, module_key, body, user_id, "completed")


@router.post(
    "/software/{software_id}/topics/{topic_key}/modules/{module_key}/reopen",
    response_model=SoftwareFactoryTopicModuleResponse,
)
def reopen_module(
    software_id: int, topic_key: str, module_key: str,
    body: UpdateModuleStatusRequest,
    user_id: str = Depends(get_current_user_id),
):
    return _handle_status_update(software_id, topic_key, module_key, body, user_id, "in_progress")


@router.get("/software/{software_id}/shared-files", response_model=list[SoftwareFactorySharedFileResponse])
def list_software_factory_shared_files(
    software_id: int,
    user_id: str = Depends(get_current_user_id),
):
    store = get_software_factory_store()
    files = store.list_shared_files_for_user(software_id, user_id=user_id)
    return [_to_shared_file_response(item) for item in files]


@router.get("/software/{software_id}/topics", response_model=list[SoftwareFactoryTopicResponse])
def list_software_factory_topics(
    software_id: int,
    user_id: str = Depends(get_current_user_id),
):
    store = get_software_factory_store()
    topics = store.list_topics_for_user(software_id, user_id=user_id)
    return [_to_topic_response(item) for item in topics]


@router.put("/software/{software_id}/topics", response_model=list[SoftwareFactoryTopicResponse])
def replace_software_factory_topics(
    software_id: int,
    body: ReplaceSoftwareFactoryTopicsRequest,
    user_id: str = Depends(get_current_user_id),
):
    store = get_software_factory_store()
    normalized: list[tuple[str, str, str]] = []
    for index, item in enumerate(body.topics):
        topic_key = str(item.get("topic_key", "")).strip()
        title = str(item.get("title", "")).strip()
        description = str(item.get("description", "")).strip()
        if not title:
            continue
        if not topic_key:
            topic_key = f"topic-{index + 1}"
        normalized.append((topic_key, title, description))
    topics = store.replace_topics_for_user(software_id, user_id=user_id, topics=normalized)
    return [_to_topic_response(item) for item in topics]


@router.post("/software/{software_id}/shared-files", response_model=SoftwareFactorySharedFileResponse)
def create_software_factory_shared_file(
    software_id: int,
    body: CreateSoftwareFactorySharedFileRequest,
    user_id: str = Depends(get_current_user_id),
):
    import shutil

    store = get_software_factory_store()
    engine = get_engine()
    file_path = body.file_path.strip()
    if not file_path:
        raise HTTPException(400, "file_path is required")
    normalized_name = body.file_name.strip() or file_path.rsplit("/", 1)[-1]
    session_id = body.session_id.strip()
    try:
        record = store.create_or_update_shared_file(
            software_id,
            user_id=user_id,
            module_key=body.module_key.strip(),
            session_id=session_id,
            file_path=file_path,
            file_name=normalized_name,
        )
    except ValueError as exc:
        code = str(exc)
        if code in {"software_not_found", "module_not_found"}:
            raise HTTPException(404, "Software project or module not found") from exc
        raise HTTPException(400, "Invalid shared file request") from exc

    # 将 session workspace 中的文件复制到 factory .share
    session_workspace = engine.session_manager.sandbox_workspace_for_session(session_id)
    src_file = (session_workspace / file_path).resolve()
    if not str(src_file).startswith(str(session_workspace.resolve())):
        raise HTTPException(400, "file_path escapes session workspace")
    if src_file.is_file():
        share_dir = store.ensure_factory_share_dir(software_id)
        dst_file = share_dir / file_path
        dst_file.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src_file, dst_file)

    return _to_shared_file_response(record)


@router.get("/software/{software_id}/coding-tasks")
def list_coding_tasks(
    software_id: int,
    user_id: str = Depends(get_current_user_id),
):
    """列出 factory .share 中每个 topic 下分工目录的任务包。"""
    store = get_software_factory_store()
    record = store.get_for_user(software_id, user_id=user_id)
    if record is None:
        raise HTTPException(404, "Software project not found")

    share_dir = store.factory_share_dir(software_id)
    if not share_dir.is_dir():
        return {"topics": []}

    result: list[dict] = []
    for topic_dir in sorted(share_dir.iterdir()):
        if not topic_dir.is_dir() or topic_dir.name.startswith("."):
            continue
        split_dir = topic_dir / "分工"
        if not split_dir.is_dir():
            continue
        tasks: list[dict] = []
        for task_dir in sorted(split_dir.iterdir()):
            if not task_dir.is_dir() or task_dir.name.startswith("."):
                continue
            md_files = [f.name for f in sorted(task_dir.iterdir()) if f.is_file() and f.suffix == ".md"]
            tasks.append({
                "name": task_dir.name,
                "path": str(task_dir.relative_to(share_dir)),
                "files": md_files,
            })
        if tasks:
            result.append({"topic_name": topic_dir.name, "tasks": tasks})

    return {"topics": result}


@router.get("/software/{software_id}/share-file-content")
def read_share_file_content(
    software_id: int,
    path: str,
    user_id: str = Depends(get_current_user_id),
):
    """读取 factory .share 中指定文件的文本内容。"""
    store = get_software_factory_store()
    record = store.get_for_user(software_id, user_id=user_id)
    if record is None:
        raise HTTPException(404, "Software project not found")

    share_dir = store.factory_share_dir(software_id)
    target = (share_dir / path).resolve()
    if not str(target).startswith(str(share_dir.resolve())):
        raise HTTPException(400, "Path escapes share directory")
    if not target.is_file():
        raise HTTPException(404, "File not found")
    try:
        content = target.read_text(encoding="utf-8")
    except Exception as exc:
        raise HTTPException(500, f"Failed to read file: {exc}") from exc
    return {"content": content}


class StartCodingRequest(BaseModel):
    topic_name: str
    task_paths: list[str]
    coding_template: str = "basic-app"
    assignee_name: str | None = None
    assignee_type: str | None = None


@router.post("/software/{software_id}/start-coding")
def start_coding(
    software_id: int,
    body: StartCodingRequest,
    user_id: str = Depends(get_current_user_id),
):
    """创建编码 session（复用 vibe-coding 机制），并将任务包放入 docs/。"""
    import shutil

    from blade_agent.server.deps import get_vibe_coding_store
    from blade_agent.services import vibe_coding as svc

    store = get_software_factory_store()
    engine = get_engine()
    record = store.get_for_user(software_id, user_id=user_id)
    if record is None:
        raise HTTPException(404, "Software project not found")

    share_dir = store.factory_share_dir(software_id)
    resolved_sources: list[tuple[str, Path]] = []
    for tp in body.task_paths:
        full = (share_dir / tp).resolve()
        if not str(full).startswith(str(share_dir.resolve())):
            raise HTTPException(400, f"Invalid task path: {tp}")
        if not full.is_dir():
            raise HTTPException(404, f"Task directory not found: {tp}")
        resolved_sources.append((tp, full))

    task_names = [Path(tp).name for tp in body.task_paths]
    project_name = record.name or "项目"
    intent = f"{project_name} / {body.topic_name} / 代码开发（{', '.join(task_names)}）"

    sf_id = software_id

    def _pre_init_hook(_sid: str, workspace: Path) -> None:
        store.sync_share_to_session(sf_id, workspace)

    session_id = engine.create_session(
        intent=intent,
        user_id=user_id,
        template_id=TemplateId.VIBE_CODING,
        pre_init_hook=_pre_init_hook,
    )

    # ---- vibe-coding 初始化：复制模板 + 注册配置 + 生成 compose ----
    coding_template = body.coding_template or "basic-app"
    session_dir = engine.get_session_sandbox(session_id)
    session_dir.mkdir(parents=True, exist_ok=True)

    templates_dir = svc.resolve_templates_dir()
    try:
        source_path = svc.template_source_path(templates_dir, coding_template)
        svc.copy_template_into_workspace(source_path, session_dir)
    except FileNotFoundError:
        pass  # 模板不存在时跳过，不阻断流程

    vibe_store = get_vibe_coding_store()
    debug_service = f"{svc.DEBUG_SERVICE_PREFIX}-{session_id}"
    try:
        config = vibe_store.create(
            session_id=session_id,
            name=intent,
            coding_template=coding_template,
            test_port=None,
            test_service=debug_service,
        )
        compose_content = svc.generate_debug_compose_content(
            debug_service, config.test_port, session_id, coding_template,
        )
        (session_dir / svc.COMPOSE_FILE).write_text(compose_content, encoding="utf-8")
    except RuntimeError:
        pass  # 配置创建失败不阻断

    # ---- 绑定 topic module session（coding 走 INSERT，1:N）----
    import uuid

    coding_sub_key = uuid.uuid4().hex[:8]
    coding_label = ", ".join(task_names)
    coding_opt = json.dumps({"task_paths": body.task_paths, "task_names": task_names}, ensure_ascii=False)

    topics = store.list_topics_for_user(software_id, user_id=user_id)
    matched_topic = next((t for t in topics if t.title == body.topic_name), None)
    if matched_topic:
        store.bind_topic_module_session(
            software_id,
            user_id=user_id,
            topic_key=matched_topic.topic_key,
            module_key="coding",
            session_id=session_id,
            sub_key=coding_sub_key,
            label=coding_label,
            opt=coding_opt,
            assignee_name=(body.assignee_name or "").strip() or None,
            assignee_type=(body.assignee_type or "").strip() or None,
        )

    # ---- 同步 .share + 任务包到 docs/ ----
    session_workspace = engine.session_manager.sandbox_workspace_for_session(session_id)
    store.sync_share_to_session(software_id, session_workspace)

    docs_dir = session_workspace / "docs"
    docs_dir.mkdir(parents=True, exist_ok=True)
    for tp, src in resolved_sources:
        dst = docs_dir / Path(tp).name
        if dst.exists():
            continue
        shutil.copytree(src, dst, dirs_exist_ok=True)

    return {"session_id": session_id, "topic_name": body.topic_name, "task_names": task_names}
