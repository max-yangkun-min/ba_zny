"""Published case library backed by the 2610 preference and asset formats."""

from __future__ import annotations

import json
import mimetypes
import re
import shutil
from io import BytesIO
from pathlib import Path
from typing import Annotated, Any, Literal, NotRequired, TypedDict
from uuid import uuid4

import httpx
from fastapi import APIRouter, Depends, File, HTTPException, Query, UploadFile
from fastapi.responses import FileResponse, Response
from PIL import Image
from pydantic import BaseModel, Field, StringConstraints

from blade_agent.server import deps
from blade_agent.server.auth import PLATFORM_USER_ID, AuthenticatedUser, UserDB
from blade_agent.server.runner_client import RunnerInternalClient

from .admin_env import _require_admin

router = APIRouter(tags=["home-cases"])
KEY = "operations.case_library"
LEGACY_KEY = "operations.home_cases"
MAX_COVER_BYTES = 5 * 1024 * 1024
COVER_FORMATS = {
    ".png": ("PNG", "image/png"),
    ".jpg": ("JPEG", "image/jpeg"),
    ".jpeg": ("JPEG", "image/jpeg"),
    ".webp": ("WEBP", "image/webp"),
}
SKILL_ID = re.compile(r"[\w.-]+/[\w.-]+")
ASSET_NAME = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}")
_SKILL_PREFIXES = (
    re.compile(r"请使用 (.+) skill 完成任务"),
    re.compile(r"请先运行 blade hub skill use (\S+) 加载技能，然后(?:完成任务：|使用它完成任务)"),
    re.compile(
        r"该技能尚未安装。请先运行 blade hub skill install (\S+) 安装，"
        r"再运行 blade hub skill use \1 加载，然后(?:完成任务：|使用它完成任务)"
    ),
)
_SECRET = re.compile(r"(?i)(bearer\s+\S+|(?:api[_-]?key|token|password|secret)\s*[:=]\s*[^\s,;]+)")
_LINK = re.compile(r"!?\[([^\]]*)\]\([^)]*\)|https?://\S+|(?:/root|/Users|/home)/[^\s]+")


class CaseEvent(TypedDict):
    role: Literal["user", "assistant"]
    content: str
    step: NotRequired[str]


class CaseInfo(BaseModel):
    name: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=80)]
    description: str = Field(default="", max_length=300)
    prompt: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=10000)]


class EditCase(CaseInfo):
    skills: list[str] = Field(default_factory=list, max_length=30)


class CreateCase(EditCase):
    session_id: str = Field(min_length=1, max_length=256)
    files: list[str] = Field(default_factory=list, max_length=12)
    record_process: bool = True


class CaseOrder(BaseModel):
    ids: list[str]


class CaseItem(TypedDict):
    id: str
    snapshot: str
    name: str
    description: str
    prompt: str
    file_count: int
    has_process: bool
    skills: list[str]
    cover: str | None
    files: list[dict[str, str]]


class Catalog(TypedDict):
    cases: list[CaseItem]
    home: list[str]


class PublishedCase(CaseInfo):
    id: str
    file_count: int
    has_process: bool
    skills: list[str]
    files: list[dict[str, str]]
    cover_url: str | None


class CaseSnapshot(PublishedCase):
    events: list[CaseEvent]


class CaseLibrary(BaseModel):
    cases: list[PublishedCase]


class SourceArtifact(BaseModel):
    name: str
    path: str
    deliverable: bool = False


class CaseSource(BaseModel):
    prompt: str
    skills: list[str]
    files: list[SourceArtifact]
    files_unavailable: bool = False


def _root(engine: Any) -> Path:
    return engine.session_manager.workspace / "session-assets" / "home-cases"


def _asset_path(root: Path, *parts: str) -> Path:
    if any(not ASSET_NAME.fullmatch(part) for part in parts):
        raise HTTPException(404, "案例文件不存在")
    resolved = root.joinpath(*parts).resolve()
    if not resolved.is_relative_to(root.resolve()):
        raise HTTPException(404, "案例文件不存在")
    return resolved


def _read_snapshot(root: Path, snapshot_id: str) -> dict[str, Any]:
    return json.loads(_asset_path(root, snapshot_id, "snapshot.json").read_text(encoding="utf-8"))


def _catalog(db: UserDB, root: Path) -> tuple[str | None, Catalog]:
    raw = db.get_preference(PLATFORM_USER_ID, KEY)
    if raw is not None:
        return raw, json.loads(raw)
    legacy = db.get_preference(PLATFORM_USER_ID, LEGACY_KEY)
    cases: list[CaseItem] = []
    for item in json.loads(legacy) if legacy else []:
        try:
            snapshot = _read_snapshot(root, item["snapshot"])
        except FileNotFoundError:
            continue
        cases.append({**item, "skills": snapshot["skills"], "files": snapshot["files"], "cover": None})
    return None, {"cases": cases, "home": [item["id"] for item in cases]}


def _save(db: UserDB, raw: str | None, catalog: Catalog) -> bool:
    return db.compare_and_set_preference(
        PLATFORM_USER_ID, KEY, raw, json.dumps(catalog, ensure_ascii=False),
    )


def _conflict() -> HTTPException:
    return HTTPException(409, "案例库已更新，请刷新后重试")


def _published(case_id: str, catalog: Catalog) -> CaseItem:
    for item in catalog["cases"]:
        if item["id"] == case_id:
            return item
    raise HTTPException(404, "案例不存在")


def _published_case(item: CaseItem) -> PublishedCase:
    return PublishedCase(
        **item,
        cover_url=f"/api/home/cases/{item['id']}/cover?v={Path(item['cover']).stem}" if item.get("cover") else None,
    )


def _validate_skills(skills: list[str]) -> list[str]:
    if any(not SKILL_ID.fullmatch(skill) for skill in skills) or len(set(skills)) != len(skills):
        raise HTTPException(422, "请选择不同的技能")
    return skills


def _clean_text(value: str) -> str:
    text = re.sub(r"<system-reminder>.*?</system-reminder>", "", value, flags=re.S)
    text = re.sub(
        r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}|(?<!\d)1[3-9]\d{9}(?!\d)|(?:sk-|ghp_)[A-Za-z0-9_-]{16,}",
        "[已隐藏]",
        text,
    )
    return _SECRET.sub("[已隐藏]", _LINK.sub(lambda m: m.group(1) or "[链接已隐藏]", text)).strip()


def _clean_events(events: list[CaseEvent]) -> tuple[list[CaseEvent], list[str]]:
    cleaned: list[CaseEvent] = []
    skills: dict[str, None] = {}
    for event in events:
        content = event["content"]
        if event["role"] == "user":
            first_line, _, prompt = content.partition("\n")
            for pattern in _SKILL_PREFIXES:
                match = pattern.fullmatch(first_line)
                if match:
                    if SKILL_ID.fullmatch(match[1]):
                        skills[match[1]] = None
                    content = prompt
                    break
        content = _clean_text(content)
        step = _clean_text(event.get("step", ""))
        if content or step:
            clean: CaseEvent = {"role": event["role"], "content": content}
            if step:
                clean["step"] = step
            cleaned.append(clean)
    return cleaned, list(skills)


def _runner(runner: RunnerInternalClient, operation: str, body: dict[str, Any]) -> dict[str, Any]:
    try:
        return runner.request_sync(operation, body)
    except httpx.HTTPStatusError as exc:
        status = exc.response.status_code
        if status == 409:
            if operation == "case-remove":
                raise _conflict() from exc
            raise HTTPException(409, "对话仍在更新，请稍后重试") from exc
        if status == 404:
            raise HTTPException(404, "对话或成果文件不存在") from exc
        if status == 413:
            raise HTTPException(413, "单个成果文件不能超过 30 MiB，合计不能超过 100 MiB") from exc
        if status in (400, 422):
            raise HTTPException(422, "请选择已完成的对话和可用的成果文件") from exc
        raise HTTPException(503, "案例服务暂不可用，请稍后重试") from exc
    except httpx.RequestError as exc:
        raise HTTPException(503, "案例服务暂不可用，请稍后重试") from exc


@router.get("/api/admin/home/cases/sessions/{session_id}")
def read_case_source(
    session_id: str,
    auth: AuthenticatedUser = Depends(_require_admin),
    runner: RunnerInternalClient = Depends(deps.get_runner_internal_client),
) -> CaseSource:
    data = _runner(runner, "case-source", {"session_id": session_id, "user_id": auth.user_id})
    events, mentioned = _clean_events(data["events"])
    return CaseSource(
        prompt=next((event["content"] for event in events if event["role"] == "user"), ""),
        skills=list(dict.fromkeys([*mentioned, *data["skills"]])),
        files=data["files"],
        files_unavailable=data.get("files_unavailable", False),
    )


@router.get("/api/home/cases")
def list_cases(
    ids: Annotated[list[str] | None, Query(max_length=4)] = None,
    _: str = Depends(deps.get_current_user_id),
    db: UserDB = Depends(deps.get_user_db),
    engine: Any = Depends(deps.get_engine),
) -> list[PublishedCase]:
    _, catalog = _catalog(db, _root(engine))
    by_id = {item["id"]: item for item in catalog["cases"]}
    return [_published_case(by_id[id]) for id in (ids if ids is not None else catalog.get("home", [])) if id in by_id]


@router.get("/api/home/cases/{case_id}", response_model=CaseSnapshot)
def read_case(
    case_id: str,
    _: str = Depends(deps.get_current_user_id),
    db: UserDB = Depends(deps.get_user_db),
    engine: Any = Depends(deps.get_engine),
) -> Response:
    root = _root(engine)
    item = _published(case_id, _catalog(db, root)[1])
    try:
        snapshot = _read_snapshot(root, item["snapshot"])
    except FileNotFoundError as exc:
        raise HTTPException(404, "案例快照不存在") from exc
    events, _ = _clean_events(snapshot["events"])
    result = CaseSnapshot(**_published_case(item).model_dump(), events=events)
    return Response(result.model_dump_json(), media_type="application/json")


@router.get("/api/home/cases/{case_id}/files/{file_id}")
def read_case_file(
    case_id: str,
    file_id: int,
    _: str = Depends(deps.get_current_user_id_with_query_token),
    db: UserDB = Depends(deps.get_user_db),
    engine: Any = Depends(deps.get_engine),
) -> FileResponse:
    root = _root(engine)
    item = _published(case_id, _catalog(db, root)[1])
    if file_id < 0 or file_id >= len(item["files"]):
        raise HTTPException(404, "成果文件不存在")
    file = item["files"][file_id]
    path = _asset_path(root, item["snapshot"], str(file_id))
    if not path.is_file():
        raise HTTPException(404, "成果文件不存在")
    return FileResponse(
        path,
        filename=file["name"],
        media_type=mimetypes.guess_type(file["name"])[0] or "application/octet-stream",
        content_disposition_type="inline",
        headers={
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:",
            "Cache-Control": "private, no-cache",
        },
    )


@router.get("/api/home/cases/{case_id}/cover")
def read_case_cover(
    case_id: str,
    _: str = Depends(deps.get_current_user_id_with_query_token),
    db: UserDB = Depends(deps.get_user_db),
    engine: Any = Depends(deps.get_engine),
) -> FileResponse:
    root = _root(engine)
    item = _published(case_id, _catalog(db, root)[1])
    parent, _, name = (item.get("cover") or "").rpartition("/")
    if parent != "covers":
        raise HTTPException(404, "封面不存在")
    path = _asset_path(root, parent, name)
    cover_format = COVER_FORMATS.get(path.suffix)
    if cover_format is None or not path.is_file():
        raise HTTPException(404, "封面不存在")
    return FileResponse(
        path, media_type=cover_format[1],
        headers={"X-Content-Type-Options": "nosniff", "Cache-Control": "private, no-cache"},
    )


@router.get("/api/skill-cases")
def list_skill_cases(
    skill: Annotated[str, Query(min_length=1, max_length=256)],
    _: str = Depends(deps.get_current_user_id),
    db: UserDB = Depends(deps.get_user_db),
    engine: Any = Depends(deps.get_engine),
) -> list[PublishedCase]:
    _, catalog = _catalog(db, _root(engine))
    matches = [item for item in catalog["cases"] if skill in item["skills"]]
    return [_published_case(item) for item in matches[:3]]


@router.get("/api/admin/cases")
def admin_cases(
    _: AuthenticatedUser = Depends(_require_admin),
    db: UserDB = Depends(deps.get_user_db),
    engine: Any = Depends(deps.get_engine),
) -> CaseLibrary:
    _, catalog = _catalog(db, _root(engine))
    return CaseLibrary(cases=[_published_case(item) for item in catalog["cases"]])


@router.post("/api/admin/cases")
def create_case(
    body: CreateCase,
    auth: AuthenticatedUser = Depends(_require_admin),
    db: UserDB = Depends(deps.get_user_db),
    engine: Any = Depends(deps.get_engine),
    runner: RunnerInternalClient = Depends(deps.get_runner_internal_client),
) -> PublishedCase:
    skills = _validate_skills(body.skills)
    case_id = uuid4().hex
    root = _root(engine)
    folder = root / case_id
    source = _runner(runner, "case-source", {
        "session_id": body.session_id, "user_id": auth.user_id, "snapshot_id": case_id,
        "files": body.files,
    })
    events, mentioned = _clean_events(source["events"])
    # A completed but empty session has no demonstration to register.
    if not any(event["content"] for event in events):
        shutil.rmtree(folder, ignore_errors=True)
        raise HTTPException(422, "该对话暂无可登记的内容")
    if not body.record_process:
        events = []
    files = source["files"]
    try:
        folder.mkdir(parents=True, exist_ok=bool(body.files))
        (folder / "snapshot.json").write_text(json.dumps({
            "events": events, "skills": list(dict.fromkeys([*mentioned, *source["skills"]])), "files": files,
        }, ensure_ascii=False), encoding="utf-8")
    except OSError:
        shutil.rmtree(folder, ignore_errors=True)
        raise

    item: CaseItem = {
        **body.model_dump(include={"name", "description", "prompt"}),
        "id": case_id, "snapshot": case_id, "skills": skills, "cover": None,
        "files": files, "file_count": len(files), "has_process": bool(events),
    }
    # Reuse the staged files when another worker wins the first CAS insert.
    for _ in range(5):
        raw, catalog = _catalog(db, root)
        catalog["cases"].append(item)
        if _save(db, raw, catalog):
            return _published_case(item)
    shutil.rmtree(folder, ignore_errors=True)
    raise _conflict()


@router.put("/api/admin/cases/order")
def reorder_cases(
    body: CaseOrder,
    _: AuthenticatedUser = Depends(_require_admin),
    db: UserDB = Depends(deps.get_user_db),
    engine: Any = Depends(deps.get_engine),
) -> dict[str, bool]:
    raw, catalog = _catalog(db, _root(engine))
    by_id = {item["id"]: item for item in catalog["cases"]}
    if len(body.ids) != len(by_id) or set(body.ids) != set(by_id):
        raise _conflict()
    catalog["cases"] = [by_id[id] for id in body.ids]
    if not _save(db, raw, catalog):
        raise _conflict()
    return {"ok": True}


@router.put("/api/admin/cases/{case_id}")
def edit_case(
    case_id: str,
    body: EditCase,
    _: AuthenticatedUser = Depends(_require_admin),
    db: UserDB = Depends(deps.get_user_db),
    engine: Any = Depends(deps.get_engine),
) -> PublishedCase:
    raw, catalog = _catalog(db, _root(engine))
    item = _published(case_id, catalog)
    _validate_skills(body.skills)
    item.update(name=body.name, description=body.description, prompt=body.prompt, skills=body.skills)
    if not _save(db, raw, catalog):
        raise _conflict()
    return _published_case(item)


@router.delete("/api/admin/cases/{case_id}")
def remove_case(
    case_id: str,
    _: AuthenticatedUser = Depends(_require_admin),
    db: UserDB = Depends(deps.get_user_db),
    engine: Any = Depends(deps.get_engine),
    runner: RunnerInternalClient = Depends(deps.get_runner_internal_client),
) -> dict[str, bool]:
    raw, catalog = _catalog(db, _root(engine))
    _published(case_id, catalog)
    catalog["cases"] = [item for item in catalog["cases"] if item["id"] != case_id]
    catalog["home"] = [id for id in catalog.get("home", []) if id != case_id]
    _runner(runner, "case-remove", {
        "id": case_id, "expected": raw, "catalog": json.dumps(catalog, ensure_ascii=False),
    })
    return {"ok": True}


@router.put("/api/admin/cases/{case_id}/cover")
def upload_case_cover(
    case_id: str,
    file: Annotated[UploadFile, File()],
    _: AuthenticatedUser = Depends(_require_admin),
    db: UserDB = Depends(deps.get_user_db),
    engine: Any = Depends(deps.get_engine),
) -> PublishedCase:
    root = _root(engine)
    raw, catalog = _catalog(db, root)
    item = _published(case_id, catalog)
    content = file.file.read(MAX_COVER_BYTES + 1)
    if len(content) > MAX_COVER_BYTES:
        raise HTTPException(413, "封面不能超过 5 MiB")
    suffix = Path(file.filename or "").suffix.lower()
    cover_format = COVER_FORMATS.get(suffix)
    invalid = "请选择有效的 PNG、JPEG 或 WebP 图片"
    if not cover_format:
        raise HTTPException(422, invalid)
    try:
        with Image.open(BytesIO(content), formats=[cover_format[0]]) as image:
            if image.width * image.height > 24_000_000:
                raise ValueError("image too large")
            image.load()
    except (OSError, SyntaxError, ValueError, Image.DecompressionBombError) as exc:
        raise HTTPException(422, invalid) from exc

    cover = f"covers/{uuid4().hex}{suffix}"
    path = root / cover
    path.parent.mkdir(parents=True, exist_ok=True)
    try:
        path.write_bytes(content)
    except OSError:
        path.unlink(missing_ok=True)
        raise
    item["cover"] = cover
    if not _save(db, raw, catalog):
        path.unlink(missing_ok=True)
        raise _conflict()
    return _published_case(item)


@router.delete("/api/admin/cases/{case_id}/cover")
def remove_case_cover(
    case_id: str,
    _: AuthenticatedUser = Depends(_require_admin),
    db: UserDB = Depends(deps.get_user_db),
    engine: Any = Depends(deps.get_engine),
) -> PublishedCase:
    raw, catalog = _catalog(db, _root(engine))
    item = _published(case_id, catalog)
    item["cover"] = None
    if not _save(db, raw, catalog):
        raise _conflict()
    return _published_case(item)
