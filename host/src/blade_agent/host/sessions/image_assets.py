"""Immutable session images and bounded, request-time wire encoding."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import io
import json
import os
import re
import tempfile
import threading
from collections import OrderedDict
from contextvars import ContextVar
from pathlib import Path
from typing import Any

from PIL import Image, ImageOps

IMAGE_ATTACHMENT_RE = re.compile(
    r"\[附件:\s*([^\]]+)\](?:\s*已上传到工作区路径:\s*([^\r\n]+))?"
)
_IMAGE_URL = re.compile(r"^/api/sessions/([^/]+)/media/([a-f0-9]{64})$")
MODEL_IMAGE_MAX_EDGE = 2000
MODEL_IMAGE_MAX_BYTES = 256 * 1024
_MODEL_ENCODING_REVISION = 2
_MAX_BYTES = 3 * 1024 * 1024
_CACHE_BYTES = 64 * 1024 * 1024
_cache: OrderedDict[tuple[str, str], str] = OrderedDict()
_cache_size = 0
_cache_lock = threading.Lock()
_work_slots = threading.BoundedSemaphore(4)
_key_locks = [threading.Lock() for _ in range(32)]
current_image_store: ContextVar[ImageAssetStore | None] = ContextVar(
    "image_store", default=None
)


def atomic_write(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temp: str | None = None
    try:
        with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as file:
            temp = file.name
            file.write(data)
            file.flush()
            os.fsync(file.fileno())
        os.replace(temp, path)
        if os.name != "nt":
            directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(directory)
            finally:
                os.close(directory)
    finally:
        if temp is not None:
            Path(temp).unlink(missing_ok=True)


def _encode_image(raw: bytes, edge: int, budget: int) -> tuple[bytes, str, int, int]:
    with Image.open(io.BytesIO(raw)) as source:
        image = ImageOps.exif_transpose(source)
        if (
            source.format in {"PNG", "JPEG", "WEBP"}
            and getattr(source, "n_frames", 1) == 1
            and source.getexif().get(274, 1) == 1
            and max(image.size) <= edge
            and len(raw) <= budget
        ):
            return raw, Image.MIME[source.format], *image.size
        if image.mode not in {"1", "L", "LA", "P", "RGB", "RGBA", "I", "I;16"}:
            image = image.convert("RGB")
        # Browser PNGs often carry an entirely opaque alpha channel. Keeping
        # that channel would prevent JPEG encoding even when the PNG is huge.
        if image.mode in {"RGBA", "LA", "PA"} or "transparency" in image.info:
            rgba = image.convert("RGBA")
            if rgba.getchannel("A").getextrema() == (255, 255):
                image = rgba.convert("RGB")
                image.info.pop("transparency", None)
        image.thumbnail((edge, edge), Image.Resampling.LANCZOS)
        while True:
            buffer = io.BytesIO()
            image.save(buffer, format="PNG")
            if buffer.tell() <= budget:
                return buffer.getvalue(), "image/png", *image.size
            if (
                image.mode not in {"RGBA", "LA", "PA"}
                and "transparency" not in image.info
            ):
                for quality in (85, 70, 55):
                    buffer = io.BytesIO()
                    # Retain full color resolution for small UI text.
                    image.convert("RGB").save(
                        buffer, format="JPEG", quality=quality, subsampling=0
                    )
                    if buffer.tell() <= budget:
                        return buffer.getvalue(), "image/jpeg", *image.size
            if max(image.size) <= 512:
                raise ValueError("图片无法在保留可读性的条件下满足发送大小限制")
            image.thumbnail(
                (max(1, int(image.width * 0.75)), max(1, int(image.height * 0.75))),
                Image.Resampling.LANCZOS,
            )


class ImageAssetStore:
    def __init__(self, session_root: Path, history_dir: Path | None = None):
        self.session_id = session_root.name
        self.root = (history_dir or session_root / ".blade" / "history") / "media"

    def _path(self, name: str) -> Path:
        path = self.root / name
        # Resource references never select arbitrary filesystem paths.
        if self.root.is_symlink() or path.is_symlink():
            raise ValueError("图片资源路径无效")
        return path

    def _derived(self, asset: str) -> dict[str, Any]:
        manifest = self._path(f"{asset}.model-v1.json")
        if manifest.exists() and self._path(f"{asset}.model-v1").is_file():
            meta = json.loads(manifest.read_bytes())
            if meta.get("encoding_revision") == _MODEL_ENCODING_REVISION:
                return meta
        raw = self._path(asset).read_bytes()
        with _work_slots:
            data, mime, width, height = _encode_image(
                raw, MODEL_IMAGE_MAX_EDGE, MODEL_IMAGE_MAX_BYTES
            )
            preview, _, _, _ = _encode_image(raw, 512, _MAX_BYTES)
        with Image.open(io.BytesIO(raw)) as source:
            original = ImageOps.exif_transpose(source)
            meta = {
                "encoding_revision": _MODEL_ENCODING_REVISION,
                "mime_type": mime,
                "width": width,
                "height": height,
                "original_width": original.width,
                "original_height": original.height,
                "frames": getattr(source, "n_frames", 1),
            }
        atomic_write(self._path(f"{asset}.model-v1"), data)
        atomic_write(self._path(f"{asset}.preview"), preview)
        atomic_write(manifest, json.dumps(meta).encode())
        return meta

    def put(self, raw: bytes) -> dict[str, Any]:
        asset = hashlib.sha256(raw).hexdigest()
        with _key_locks[int(asset[:2], 16) % len(_key_locks)]:
            path = self._path(asset)
            if not path.exists():
                # Validate before publishing new input; migration preserves original bytes.
                with Image.open(io.BytesIO(raw)) as image:
                    image.verify()
                atomic_write(path, raw)
            meta = self._derived(asset)
        return {
            "type": "image_url",
            "image_url": {
                "url": f"/api/sessions/{self.session_id}/media/{asset}",
                "width": meta["width"],
                "height": meta["height"],
                "original_width": meta["original_width"],
                "original_height": meta["original_height"],
            },
        }

    def externalize(self, value: Any) -> Any:
        """Copy only changed branches, retaining part order and provider detail."""
        if isinstance(value, list):
            return [self.externalize(item) for item in value]
        if not isinstance(value, dict):
            return value
        raw: str | None = None
        if value.get("type") == "image_url":
            url = (value.get("image_url") or {}).get("url", "")
            match = _IMAGE_URL.fullmatch(url) if isinstance(url, str) else None
            if match and match[1] != self.session_id and self._path(match[2]).is_file():
                return {
                    **value,
                    "image_url": {
                        **value["image_url"],
                        "url": f"/api/sessions/{self.session_id}/media/{match[2]}",
                    },
                }
            if isinstance(url, str) and url.startswith("data:image/"):
                header, separator, payload = url.partition(",")
                if separator and ";base64" in header:
                    raw = payload
        elif value.get("type") == "image":
            source = value.get("source") or {}
            if source.get("type") == "base64":
                raw = source.get("data")
            elif isinstance(value.get("data"), str):
                raw = value["data"]
        if raw is not None:
            part = self.put(base64.b64decode(raw, validate=True))
            detail = (value.get("image_url") or {}).get("detail")
            if detail is not None:
                part["image_url"]["detail"] = detail
            return {
                **{
                    key: item
                    for key, item in value.items()
                    if key not in {"source", "data", "mimeType", "mime_type"}
                },
                **part,
            }
        updated = {key: self.externalize(item) for key, item in value.items()}
        expose_user_images(updated)
        return updated

    def wire_url(self, url: str) -> str:
        global _cache_size
        match = _IMAGE_URL.fullmatch(url)
        if match is None:
            return url
        if match[1] != self.session_id:
            raise ValueError("图片不属于当前会话")
        asset = match[2]
        # Check resource availability before cache access, including after session deletion.
        if not self._path(asset).is_file():
            raise FileNotFoundError("历史图片不存在")
        key = (str(self.root.resolve()), asset)
        with _key_locks[int(asset[:2], 16) % len(_key_locks)]:
            with _cache_lock:
                cached = _cache.get(key)
                if cached is not None:
                    _cache.move_to_end(key)
                    return cached
            meta = self._derived(asset)
            data = self._path(f"{asset}.model-v1").read_bytes()
            encoded = f"data:{meta['mime_type']};base64,{base64.b64encode(data).decode('ascii')}"
            with _cache_lock:
                while _cache and _cache_size + len(encoded) > _CACHE_BYTES:
                    _, evicted = _cache.popitem(last=False)
                    _cache_size -= len(evicted)
                if len(encoded) <= _CACHE_BYTES:
                    _cache[key] = encoded
                    _cache_size += len(encoded)
            return encoded

    def materialize(self, messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
        result = []
        for message in messages:
            content = message.get("content")
            if not isinstance(content, list):
                result.append(message)
                continue
            parts = []
            for part in content:
                if isinstance(part, dict) and part.get("type") in {
                    "image_url",
                    "image",
                }:
                    part = self.externalize(part)
                    if part.get("type") != "image_url":
                        parts.append(part)
                        continue
                    payload = part.get("image_url") or {}
                    url = payload.get("url", "")
                    wire = {"url": self.wire_url(url)}
                    refs = current_wire_images.get()
                    if refs is not None and _IMAGE_URL.fullmatch(url):
                        refs[wire["url"]] = url + "?variant=model-v1"
                    if "detail" in payload:
                        wire["detail"] = payload["detail"]
                    parts.append({"type": "image_url", "image_url": wire})
                    match = _IMAGE_URL.fullmatch(url)
                    if match:
                        meta = self._derived(match[2])
                        if (meta["original_width"], meta["original_height"]) != (
                            meta["width"],
                            meta["height"],
                        ):
                            parts.append(
                                {
                                    "type": "text",
                                    "text": (
                                        f"[Image: original {meta['original_width']}x{meta['original_height']}, "
                                        f"displayed at {meta['width']}x{meta['height']}. "
                                        "Map coordinates using the original/displayed dimensions.]"
                                    ),
                                }
                            )
                        if meta["frames"] > 1:
                            parts.append(
                                {
                                    "type": "text",
                                    "text": "[Animated image: only the first frame is shown.]",
                                }
                            )
                else:
                    parts.append(part)
            result.append({**message, "content": parts})
        return result


async def externalize_tool_result(result: Any) -> Any:
    store = current_image_store.get()
    if store is not None and result.extra_content:
        result.extra_content = await asyncio.to_thread(
            store.externalize, result.extra_content
        )
    return result


class ImageAssetLLMClient:
    """Bind resource access to the already-authorized session, including background calls."""

    def __init__(self, inner: Any, store: ImageAssetStore):
        self._inner = inner
        self.store = store

    def __getattr__(self, name: str) -> Any:
        return getattr(self._inner, name)

    async def complete(
        self, messages: list[dict[str, Any]], **kwargs: Any
    ) -> dict[str, Any]:
        token = current_image_store.set(self.store)
        wire_token = current_wire_images.set({})
        try:
            return await self._inner.complete(messages, **kwargs)
        finally:
            current_wire_images.reset(wire_token)
            current_image_store.reset(token)


current_wire_images: ContextVar[dict[str, str] | None] = ContextVar(
    "wire_images", default=None
)


def reference_payload(value: Any) -> Any:
    """Keep exact non-image wire fields while replacing captured binary payloads."""
    refs = current_wire_images.get() or {}
    if isinstance(value, list):
        return [reference_payload(item) for item in value]
    if isinstance(value, dict):
        return {
            key: refs.get(item, item)
            if isinstance(item, str)
            else reference_payload(item)
            for key, item in value.items()
        }
    return value


def display_with_images(display: Any, runtime: Any) -> Any:
    if not isinstance(runtime, list):
        return display
    images = [
        part
        for part in runtime
        if isinstance(part, dict) and part.get("type") == "image_url"
    ]
    if not images:
        return display
    parts = (
        list(display)
        if isinstance(display, list)
        else [{"type": "text", "text": display}]
    )
    urls = {
        part.get("image_url", {}).get("url") for part in parts if isinstance(part, dict)
    }
    parts.extend(part for part in images if part["image_url"]["url"] not in urls)
    return parts


def expose_user_images(message: dict[str, Any]) -> None:
    if message.get("role") != "user":
        return
    runtime = message.get("_runtime_content", message.get("content"))
    if isinstance(runtime, list):
        images = [
            part
            for part in runtime
            if isinstance(part, dict) and part.get("type") == "image_url"
        ]
        paths = list(
            dict.fromkeys(
                (match[2] or match[1]).strip()
                for part in runtime
                if isinstance(part, dict) and part.get("type") == "text"
                for match in IMAGE_ATTACHMENT_RE.finditer(str(part.get("text", "")))
                if Path((match[2] or match[1]).strip()).suffix.lower()
                in {".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"}
            )
        )
        # Old attachments were injected in this order. Only recover the mapping
        # when all image attachments are accounted for; never guess a missing one.
        if len(paths) == len(images):
            for part, path in zip(images, paths, strict=True):
                part["image_url"].setdefault("source_path", path)
    if "_runtime_content" in message:
        message["content"] = display_with_images(message.get("content", ""), runtime)
    if "_display_content" in message:
        message["_display_content"] = display_with_images(
            message["_display_content"], runtime
        )
