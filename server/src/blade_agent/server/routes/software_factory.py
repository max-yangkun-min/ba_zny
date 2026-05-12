"""Software factory homepage routes."""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from blade_agent.server.deps import get_current_user_id, get_software_factory_store
from blade_agent.server.deps import get_engine

router = APIRouter(prefix="/api/software-factory", tags=["software-factory"])


class SoftwareFactoryModuleResponse(BaseModel):
    module_key: str
    module_name: str
    required: bool
    enabled: bool
    order_index: int
    session_id: str | None
    started_at: str | None
    first_output_at: str | None


class SoftwareFactorySoftwareResponse(BaseModel):
    id: int
    name: str
    description: str
    created_at: str
    updated_at: str
    modules: list[SoftwareFactoryModuleResponse]


class CreateSoftwareFactorySoftwareRequest(BaseModel):
    name: str = Field(..., min_length=1, max_length=128)
    description: str = Field(default="", max_length=2000)
    enable_ui_design: bool = True
    enable_technical_design: bool = True
    enable_work_split: bool = True


class BindSoftwareFactoryModuleSessionRequest(BaseModel):
    session_id: str = Field(..., min_length=1, max_length=128)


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


def _to_response(record) -> SoftwareFactorySoftwareResponse:
    return SoftwareFactorySoftwareResponse(
        id=record.id,
        name=record.name,
        description=record.description,
        created_at=record.created_at,
        updated_at=record.updated_at,
        modules=[
            SoftwareFactoryModuleResponse(
                module_key=item.module_key,
                module_name=item.module_name,
                required=item.required,
                enabled=item.enabled,
                order_index=item.order_index,
                session_id=item.session_id,
                started_at=item.started_at,
                first_output_at=item.first_output_at,
            )
            for item in record.modules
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
        enable_ui_design=body.enable_ui_design,
        enable_technical_design=body.enable_technical_design,
        enable_work_split=body.enable_work_split,
    )
    return _to_response(record)


@router.patch("/software/{software_id}/modules/{module_key}/session", response_model=SoftwareFactorySoftwareResponse)
def bind_software_factory_module_session(
    software_id: int,
    module_key: str,
    body: BindSoftwareFactoryModuleSessionRequest,
    user_id: str = Depends(get_current_user_id),
):
    store = get_software_factory_store()
    engine = get_engine()
    record = store.bind_module_session(
        software_id,
        user_id=user_id,
        module_key=module_key,
        session_id=body.session_id.strip(),
    )
    if record is None:
        raise HTTPException(404, "Software project or module not found")
    try:
        session_workspace = engine.session_manager.user_workspace(body.session_id.strip())
        store.ensure_session_share_link(software_id, session_workspace)
    except ValueError as exc:
        code = str(exc)
        if code == "session_share_dir_not_empty":
            raise HTTPException(409, "Session .share directory is not empty") from exc
        if code == "session_share_path_conflict":
            raise HTTPException(409, "Session .share path conflicts with existing file") from exc
        raise HTTPException(500, "Failed to prepare session shared workspace") from exc
    return _to_response(record)


@router.get("/software/{software_id}/shared-files", response_model=list[SoftwareFactorySharedFileResponse])
def list_software_factory_shared_files(
    software_id: int,
    user_id: str = Depends(get_current_user_id),
):
    store = get_software_factory_store()
    files = store.list_shared_files_for_user(software_id, user_id=user_id)
    return [_to_shared_file_response(item) for item in files]


@router.post("/software/{software_id}/shared-files", response_model=SoftwareFactorySharedFileResponse)
def create_software_factory_shared_file(
    software_id: int,
    body: CreateSoftwareFactorySharedFileRequest,
    user_id: str = Depends(get_current_user_id),
):
    store = get_software_factory_store()
    file_path = body.file_path.strip()
    if not file_path:
        raise HTTPException(400, "file_path is required")
    normalized_name = body.file_name.strip() or file_path.rsplit("/", 1)[-1]
    try:
        record = store.create_or_update_shared_file(
            software_id,
            user_id=user_id,
            module_key=body.module_key.strip(),
            session_id=body.session_id.strip(),
            file_path=file_path,
            file_name=normalized_name,
        )
    except ValueError as exc:
        code = str(exc)
        if code in {"software_not_found", "module_not_found"}:
            raise HTTPException(404, "Software project or module not found") from exc
        if code == "module_session_not_bound":
            raise HTTPException(400, "Module session is not bound yet") from exc
        if code == "module_session_mismatch":
            raise HTTPException(400, "Session does not match module binding") from exc
        raise HTTPException(400, "Invalid shared file request") from exc
    return _to_shared_file_response(record)
