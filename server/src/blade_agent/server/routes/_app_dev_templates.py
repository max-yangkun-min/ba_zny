"""Blade Hub template integration helpers for App Dev."""

from __future__ import annotations

import io
import zipfile
from pathlib import Path, PurePosixPath
from typing import Any, ClassVar
from urllib.parse import quote

import httpx
from fastapi import HTTPException
from pydantic import BaseModel, Field, model_validator

from blade_agent.host.skills.registry_url import normalized_registry_url

HUB_TEMPLATE_TIMEOUT = 30.0
MAX_TEMPLATE_ZIP_SIZE = 150 * 1024 * 1024

# 软件工厂新建项目默认起步用的骨架——不是 Hub 模板市场里任选的一个模板，是每个
# 新项目都会走的核心路径，不能像其他模板那样必须转发 Blade Hub 才能拿到：Hub
# 不在线/拉不到（尤其是离线部署，永远拉不到）时，之前的退化是"当空目录起步"，
# 等于骨架形同虚设。随代码一起打包在本地（跟 builtin/clis、builtin/skills 一样是
# 平台自带资产，不是 server 自己的运行时状态），跟 Hub 是否可达无关。
BUNDLED_STARTER_TEMPLATE_OWNER = "software-factory"
BUNDLED_STARTER_TEMPLATE_SLUG = "software-factory-starter"


def _bundled_starter_template_dir() -> Path:
    """定位 builtin/templates/<slug>——正式镜像里这个模块会被编译成原生扩展，
    `__file__` 相对仓库根的层级不一定和源码树一致，跟 default_blade_cli_binary_path
    同样的做法：往上找到 builtin/ 这个仓库根标志目录，不写死相对层级。
    """
    for parent in Path(__file__).resolve().parents:
        candidate = parent / "builtin" / "templates" / BUNDLED_STARTER_TEMPLATE_SLUG
        if candidate.is_dir():
            return candidate
    raise HTTPException(500, "起步骨架未随镜像打包，请联系管理员")


def bundled_starter_template_zip() -> bytes:
    """把本地打包的起步骨架现场压成 zip——结构跟 Hub 下载接口一致（无顶层目录）。"""
    template_dir = _bundled_starter_template_dir()
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as zout:
        for path in sorted(template_dir.rglob("*")):
            if path.is_dir():
                continue
            rel = path.relative_to(template_dir).as_posix()
            zout.writestr(rel, path.read_bytes())
    return out.getvalue()


class SoftwareFactoryTemplateCategory(BaseModel):
    id: str
    label: str


class SoftwareFactoryTemplateBadge(BaseModel):
    text: str | None = None
    color: str | None = None


class SoftwareFactoryTemplateMeta(BaseModel):
    stack: list[str] = Field(default_factory=list)
    fit: list[str] = Field(default_factory=list)
    tags: list[str] = Field(default_factory=list)
    difficulty: str | None = None
    estimated_minutes: int | None = None
    author: str | None = None
    updated_at: str | None = None


class SoftwareFactoryTemplateCoverImage(BaseModel):
    path: str | None = None
    alt: str | None = None


class SoftwareFactoryTemplateDemoVideo(BaseModel):
    path: str | None = None
    mime_type: str | None = None
    size_bytes: int | None = None
    duration_seconds: int | None = None
    poster: str | None = None
    title: str | None = None
    description: str | None = None


class SoftwareFactoryTemplateScreenshot(BaseModel):
    path: str | None = None
    title: str | None = None


class SoftwareFactoryTemplateMedia(BaseModel):
    cover: SoftwareFactoryTemplateCoverImage | None = None
    demo_video: SoftwareFactoryTemplateDemoVideo | None = None
    screenshots: list[SoftwareFactoryTemplateScreenshot] = Field(default_factory=list)


class _LiftStr(BaseModel):
    """Accept a bare string where the manifest declares an object list.

    Many template manifests write ``usage_steps`` / ``outputs`` as plain string
    lists. Rejecting them would drop the whole detail payload, and the UI would
    silently render as "no media at all".
    """

    LIFT_FIELD: ClassVar[str]

    @model_validator(mode="before")
    @classmethod
    def _lift(cls, value: object) -> object:
        return {cls.LIFT_FIELD: value} if isinstance(value, str) else value


class SoftwareFactoryTemplateUsageStep(_LiftStr):
    LIFT_FIELD = "title"

    step: int = 0
    title: str = ""
    description: str | None = None


class SoftwareFactoryTemplateAgent(_LiftStr):
    LIFT_FIELD = "name"

    key: str | None = None
    name: str = ""
    role: str | None = None
    description: str | None = None
    default: bool = False


class SoftwareFactoryTemplateOutput(_LiftStr):
    LIFT_FIELD = "name"

    type: str | None = None
    name: str = ""
    description: str | None = None


class SoftwareFactoryTemplateSummary(BaseModel):
    # id 是 BH 返回的路由键（当前形如 "<owner>/<slug>"），BA/前端原样转发，
    # 不推导、不重组——形状真值见 app_dev_templates.py 模块文档字符串。
    # owner/slug 是 BH 顺带给的展示字段，slug 只用于文件名、标题兜底之类。
    id: str = ""
    owner: str = ""
    slug: str
    title: str
    summary: str = ""
    category: SoftwareFactoryTemplateCategory
    badge: SoftwareFactoryTemplateBadge | None = None
    meta: SoftwareFactoryTemplateMeta = Field(
        default_factory=SoftwareFactoryTemplateMeta
    )
    cover: str | None = None
    order: int = 0


class SoftwareFactoryTemplateDetail(SoftwareFactoryTemplateSummary):
    description: str = ""
    media: SoftwareFactoryTemplateMedia = Field(
        default_factory=SoftwareFactoryTemplateMedia
    )
    included: list[str] = Field(default_factory=list)
    usage_steps: list[SoftwareFactoryTemplateUsageStep] = Field(default_factory=list)
    creation: dict[str, Any] | None = None
    capabilities: list[str] = Field(default_factory=list)
    agents: list[SoftwareFactoryTemplateAgent] = Field(default_factory=list)
    outputs: list[SoftwareFactoryTemplateOutput] = Field(default_factory=list)


class SoftwareFactoryTemplateListResponse(BaseModel):
    items: list[SoftwareFactoryTemplateSummary]
    total: int
    offset: int
    limit: int


def _hub_base_url() -> str:
    base_url = normalized_registry_url()
    if not base_url:
        raise HTTPException(503, "模板中心地址未配置，请设置 BLADE_SERVICE_HUB_URL")
    return base_url


def _hub_api_url(path: str) -> str:
    return f"{_hub_base_url()}/api/software-factory{path}"


def _quote_id(template_id: str) -> str:
    """把 BH 的模板 id 逐段 quote 成 URL 片段——id 可能含 "/"（如 owner/slug），
    斜杠是 BH 路由结构的一部分，要保留，不能整体 quote。"""
    return "/".join(
        quote(part, safe="") for part in template_id.split("/") if part
    )


def _raise_hub_error(exc: httpx.HTTPStatusError) -> None:
    status = exc.response.status_code
    if status == 404:
        raise HTTPException(404, "模板不存在") from exc
    raise HTTPException(502, "模板中心暂时不可用，请稍后重试") from exc


def _hub_get_json(
    path: str,
    params: dict[str, Any] | None = None,
    headers: dict[str, str] | None = None,
) -> dict[str, Any]:
    try:
        with httpx.Client(
            timeout=HUB_TEMPLATE_TIMEOUT, follow_redirects=True
        ) as client:
            response = client.get(_hub_api_url(path), params=params, headers=headers)
            response.raise_for_status()
            payload = response.json()
    except httpx.HTTPStatusError as exc:
        _raise_hub_error(exc)
    except (httpx.HTTPError, ValueError) as exc:
        raise HTTPException(502, "模板中心暂时不可用，请稍后重试") from exc
    if not isinstance(payload, dict):
        raise HTTPException(502, "模板中心返回了无法识别的数据")
    return payload


def list_hub_templates(
    offset: int, limit: int, headers: dict[str, str] | None = None
) -> SoftwareFactoryTemplateListResponse:
    """列出**当前用户在 BH 可见**的模板。

    headers 缺省（拿不到用户凭证）时 BH 按匿名处理，只会返回预置精选那一批。
    """
    payload = _hub_get_json("", {"offset": offset, "limit": limit}, headers)
    if "items" not in payload and "templates" in payload:
        payload = {**payload, "items": payload["templates"]}
    return SoftwareFactoryTemplateListResponse.model_validate(payload)


def get_hub_template(
    template_id: str, headers: dict[str, str] | None = None
) -> SoftwareFactoryTemplateDetail:
    payload = _hub_get_json(f"/{_quote_id(template_id)}", None, headers)
    return SoftwareFactoryTemplateDetail.model_validate(payload)


def download_hub_template(
    template_id: str, headers: dict[str, str] | None = None
) -> bytes:
    try:
        with httpx.Client(
            timeout=HUB_TEMPLATE_TIMEOUT, follow_redirects=True
        ) as client:
            with client.stream(
                "GET",
                _hub_api_url(f"/{_quote_id(template_id)}/download"),
                headers=headers,
            ) as response:
                response.raise_for_status()
                content_length = response.headers.get("content-length")
                if content_length is not None:
                    try:
                        if int(content_length) > MAX_TEMPLATE_ZIP_SIZE:
                            raise HTTPException(413, "模板文件过大")
                    except ValueError:
                        pass

                content = bytearray()
                for chunk in response.iter_bytes():
                    if len(content) + len(chunk) > MAX_TEMPLATE_ZIP_SIZE:
                        raise HTTPException(413, "模板文件过大")
                    content.extend(chunk)
    except httpx.HTTPStatusError as exc:
        _raise_hub_error(exc)
    except httpx.HTTPError as exc:
        raise HTTPException(502, "模板中心暂时不可用，请稍后重试") from exc
    return bytes(content)


def _safe_zip_parts(raw_name: str) -> tuple[str, ...]:
    normalized = raw_name.replace("\\", "/")
    pure_path = PurePosixPath(normalized)
    if pure_path.is_absolute():
        raise HTTPException(400, "模板压缩包包含不安全路径")
    parts = tuple(part for part in pure_path.parts if part not in {"", "."})
    if not parts or any(part == ".." for part in parts):
        raise HTTPException(400, "模板压缩包包含不安全路径")
    return parts


def fetch_hub_template_media(
    template_id: str,
    media_path: str,
    range_header: str | None = None,
    auth_headers: dict[str, str] | None = None,
) -> tuple[bytes, int, str | None, dict[str, str]]:
    parts = _safe_zip_parts(media_path)
    safe_media_path = "/".join(parts)
    headers: dict[str, str] = dict(auth_headers or {})
    if range_header:
        headers["Range"] = range_header
    try:
        with httpx.Client(
            timeout=HUB_TEMPLATE_TIMEOUT, follow_redirects=True
        ) as client:
            response = client.get(
                _hub_api_url(
                    f"/{_quote_id(template_id)}"
                    f"/media/{quote(safe_media_path, safe='/')}"
                ),
                headers=headers,
            )
    except httpx.HTTPError as exc:
        raise HTTPException(502, "模板中心暂时不可用，请稍后重试") from exc
    if response.status_code == 404:
        raise HTTPException(404, "模板素材不存在")
    if response.status_code not in {200, 206}:
        raise HTTPException(502, "模板素材暂时不可用")
    passthrough: dict[str, str] = {"X-Content-Type-Options": "nosniff"}
    for key in ("content-range", "accept-ranges", "cache-control", "etag"):
        value = response.headers.get(key)
        if value:
            passthrough[key] = value
    return (
        response.content,
        response.status_code,
        response.headers.get("content-type"),
        passthrough,
    )
