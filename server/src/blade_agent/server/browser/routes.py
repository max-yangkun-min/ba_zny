"""Download a browser extension package configured for this server."""

from __future__ import annotations

import asyncio
import io
import json
import re
import zipfile
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException, Request, Response

from blade_agent.server.deps import get_current_user_id

router = APIRouter(tags=["browser"])


_EXTENSION_IMAGE_DIR = Path("/app/browser-extension")
_CONFIG_JS_NAME = "config.js"
_BUILD_ID_LEN = 8


def _extension_dir() -> Path | None:
    if _EXTENSION_IMAGE_DIR.is_dir():
        return _EXTENSION_IMAGE_DIR
    for parent in Path(__file__).resolve().parents:
        candidate = parent / "browser-extension"
        if candidate.is_dir() and (parent / ".git").exists():
            return candidate
    return None


def _build_extension_zip(source: Path, server_url: str, build_id: str) -> bytes:
    """打包插件目录。**调用方必须放进线程池**：遍历加 DEFLATE 都是阻塞的。"""
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        for path in sorted(source.rglob("*")):
            if not path.is_file():
                continue
            relative_path = path.relative_to(source)
            archive_path = f"blade-browser-extension/{relative_path}"
            if relative_path.as_posix() == _CONFIG_JS_NAME:
                archive.writestr(archive_path, _packaged_extension_config(path, server_url, build_id))
            else:
                archive.write(path, archive_path)
    return buffer.getvalue()


@router.get("/api/browser/extension.zip")
async def download_extension(
    request: Request,
    user_id: str = Depends(get_current_user_id),
) -> Response:
    source = _extension_dir()
    if source is None:
        raise HTTPException(404, "插件目录不存在，请检查部署")
    server_url = _public_server_url(request)
    build_id = await asyncio.to_thread(_extension_build_id, source)
    content = await asyncio.to_thread(_build_extension_zip, source, server_url, build_id)
    return Response(
        content=content,
        media_type="application/zip",
        headers={"Content-Disposition": 'attachment; filename="blade-browser-extension.zip"'},
    )


def _public_server_url(request: Request) -> str:
    forwarded_proto = request.headers.get("x-forwarded-proto", "").split(",", 1)[0].strip()
    forwarded_host = request.headers.get("x-forwarded-host", "").split(",", 1)[0].strip()
    proto = forwarded_proto or request.url.scheme
    host = forwarded_host or request.headers.get("host") or request.url.netloc
    if proto in {"http", "https"} and host:
        return f"{proto}://{host}".rstrip("/")
    return str(request.base_url).rstrip("/")


def _packaged_extension_config(config_path: Path, server_url: str, build_id: str) -> str:
    source = config_path.read_text(encoding="utf-8")
    source = re.sub(
        r'export const DEFAULT_BA_URL = ".*?";',
        f"export const DEFAULT_BA_URL = {json.dumps(server_url)};",
        source,
        count=1,
    )
    return re.sub(
        r'export const EXTENSION_BUILD_ID = ".*?";',
        f"export const EXTENSION_BUILD_ID = {json.dumps(build_id)};",
        source,
        count=1,
    )


def _extension_build_id(source: Path) -> str:
    """由插件包全部内容派生的稳定构建标识。

    对整个插件目录（排除 node_modules 等构建中间产物）做 sha256 前 8 位：任何
    代码或资源变化都会改变 id，诚实回答「浏览器加载的还是不是刚准备的那一份」。
    只对 manifest.json 取 hash 会在只改代码/资源、manifest 不变时给出相同的 id，
    客户端就会把「加载了旧扩展」误报成「更新已生效」。

    注意这个遍历会随目录规模变慢，调用方必须放进线程池（见 download_extension）。
    """
    import hashlib

    digest = hashlib.sha256()
    files: list[Path] = []
    for path in sorted(source.rglob("*")):
        if not path.is_file():
            continue
        relative = path.relative_to(source)
        if relative.parts and relative.parts[0] == "node_modules":
            continue
        files.append(path)
    if not files:
        return ""
    for path in files:
        digest.update(path.relative_to(source).as_posix().encode("utf-8"))
        digest.update(b"\0")
        with path.open("rb") as handle:
            for block in iter(lambda: handle.read(1024 * 1024), b""):
                digest.update(block)
        digest.update(b"\0")
    return digest.hexdigest()[: _BUILD_ID_LEN]
