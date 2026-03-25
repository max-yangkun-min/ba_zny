"""Frontend config file endpoints backed by a local data directory."""

from __future__ import annotations

import os
import shutil
from pathlib import Path
from uuid import uuid4

from fastapi import APIRouter, HTTPException, Request, Response
from fastapi.responses import FileResponse

router = APIRouter(prefix="/frontend_config", tags=["frontend-config"])

_ALLOWED_METHODS = "GET, PUT, DELETE, OPTIONS"
_MAX_UPLOAD_BYTES = 1024 * 1024


def _apply_headers(response: Response) -> Response:
    response.headers["Access-Control-Allow-Origin"] = "*"
    response.headers["Access-Control-Allow-Methods"] = _ALLOWED_METHODS
    response.headers["Access-Control-Allow-Headers"] = (
        "Content-Type, Authorization, Depth, Accept"
    )
    response.headers["Access-Control-Expose-Headers"] = "Content-Length"
    response.headers["Allow"] = _ALLOWED_METHODS
    return response


def _get_config_root() -> Path:
    configured = os.environ.get("FRONTEND_CONFIG_DIR", "data/frontend_config")
    return Path(configured).expanduser().resolve()


def _normalize_path(file_path: str) -> Path:
    parts: list[str] = []
    for part in file_path.split("/"):
        if part in {"", "."}:
            continue
        if part == "..":
            raise HTTPException(status_code=400, detail="Invalid path")
        parts.append(part)

    if not parts:
        raise HTTPException(status_code=400, detail="Path required")
    return Path(*parts)


def _resolve_path(file_path: str) -> Path:
    root = _get_config_root()
    resolved = (root / _normalize_path(file_path)).resolve()
    try:
        resolved.relative_to(root)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail="Invalid path") from exc
    return resolved


def _validate_content_length(request: Request) -> None:
    content_length = request.headers.get("content-length")
    if content_length is None:
        return

    try:
        size = int(content_length)
    except ValueError:
        return

    if size > _MAX_UPLOAD_BYTES:
        raise HTTPException(status_code=413, detail="Payload too large")


async def _write_payload(request: Request, destination: Path) -> None:
    _validate_content_length(request)

    temp_path = destination.parent / f".{destination.name}.{uuid4().hex}.tmp"
    written = 0

    try:
        with temp_path.open("wb") as file_obj:
            async for chunk in request.stream():
                written += len(chunk)
                if written > _MAX_UPLOAD_BYTES:
                    raise HTTPException(status_code=413, detail="Payload too large")
                if chunk:
                    file_obj.write(chunk)

        temp_path.replace(destination)
    except Exception:
        temp_path.unlink(missing_ok=True)
        raise


@router.options("/{file_path:path}", include_in_schema=False)
def options(file_path: str) -> Response:
    del file_path
    return _apply_headers(Response(status_code=204))


@router.get("/{file_path:path}", include_in_schema=False)
def read_config(file_path: str) -> Response:
    resolved = _resolve_path(file_path)
    if not resolved.exists() or resolved.is_dir():
        raise HTTPException(status_code=404, detail="Not Found")

    media_type = "application/json" if resolved.suffix == ".json" else None
    return _apply_headers(FileResponse(resolved, media_type=media_type))


@router.put("/{file_path:path}", include_in_schema=False)
async def write_config(file_path: str, request: Request) -> Response:
    resolved = _resolve_path(file_path)
    if resolved.exists() and resolved.is_dir():
        raise HTTPException(status_code=409, detail="Path refers to a directory")

    try:
        resolved.parent.mkdir(parents=True, exist_ok=True)
    except (FileExistsError, NotADirectoryError) as exc:
        raise HTTPException(
            status_code=409, detail="Parent path is not a directory"
        ) from exc

    existed = resolved.exists()
    await _write_payload(request, resolved)
    status_code = 204 if existed else 201
    return _apply_headers(Response(status_code=status_code))


@router.delete("/{file_path:path}", include_in_schema=False)
def delete_config(file_path: str) -> Response:
    resolved = _resolve_path(file_path)
    if not resolved.exists():
        raise HTTPException(status_code=404, detail="Not Found")

    if resolved.is_dir():
        shutil.rmtree(resolved)
    else:
        resolved.unlink()

    return _apply_headers(Response(status_code=204))
