"""Blade Hub 知识库检索客户端与结果整理。

知识库由 blade_hub 托管（`/api/kb`），这里只做三件事：带用户票调检索接口、
把命中整理成模型好读的编号列表、给 @ 了知识库的那一轮生成上下文说明。
`kb_search` 工具和 chat:send 的预检索共用这一份，避免两处各写一套请求形状。
"""

from __future__ import annotations

import html
import json
import logging
from dataclasses import dataclass, field
from typing import Any

import httpx

from .llm.config import get_ssl_verify
from .skills.registry_files import registry_auth_headers
from .skills.registry_url import normalized_registry_url, registry_enabled

logger = logging.getLogger(__name__)

DEFAULT_TOP_K = 8
MAX_TOP_K = 20
_TIMEOUT_SECONDS = 20
# 单条命中给模型看的正文上限；再长的切片对回答没有增益，只会挤占上下文。
_HIT_TEXT_LIMIT = 1200


class KnowledgeBaseError(RuntimeError):
    """检索知识库失败（未配置 Hub、没有用户票、Hub 返回错误或网络问题）。"""


@dataclass(slots=True)
class KnowledgeBaseInfo:
    id: int
    name: str
    description: str = ""


@dataclass(slots=True)
class KnowledgeHit:
    chunk_id: int | None
    kb_id: int | None
    kb_name: str
    doc_id: int | None
    title: str
    path: str
    score: float | None
    text: str
    page: int | None = None
    heading: str = ""
    preview_url: str = ""

    def to_payload(self, index: int) -> dict[str, Any]:
        """给工具结果用的结构化形态；`n` 就是模型引用时写的 [n]。"""
        payload: dict[str, Any] = {
            "n": index,
            "kb_id": self.kb_id,
            "kb_name": self.kb_name,
            "doc_id": self.doc_id,
            "chunk_id": self.chunk_id,
            "title": self.title,
            "path": self.path,
            "score": self.score,
            "text": self.text,
        }
        if self.page is not None:
            payload["page"] = self.page
        if self.heading:
            payload["heading"] = self.heading
        if self.preview_url:
            payload["preview_url"] = self.preview_url
        return payload


@dataclass(slots=True)
class KnowledgeSearchResult:
    took_ms: int | None
    hits: list[KnowledgeHit] = field(default_factory=list)


def _as_int(value: Any) -> int | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, float) and value.is_integer():
        return int(value)
    if isinstance(value, str) and value.strip().lstrip("-").isdigit():
        return int(value.strip())
    return None


def _as_float(value: Any) -> float | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return float(value)
    return None


def _as_text(value: Any) -> str:
    return value.strip() if isinstance(value, str) else ""


def coerce_kb_ids(value: Any) -> list[int]:
    """把前端 / 模型给的 kb_ids 统一成去重后的整数列表；非法项直接丢弃。"""
    if value in (None, ""):
        return []
    if isinstance(value, (int, str)):
        value = [value]
    if not isinstance(value, (list, tuple)):
        raise ValueError("kb_ids 必须是整数数组")
    result: list[int] = []
    for item in value:
        parsed = _as_int(item)
        if parsed is None:
            raise ValueError("kb_ids 必须是整数数组")
        if parsed not in result:
            result.append(parsed)
    return result


def coerce_top_k(value: Any, *, default: int = DEFAULT_TOP_K) -> int:
    if value in (None, ""):
        return default
    parsed = _as_int(value)
    if parsed is None:
        raise ValueError("top_k 必须是整数")
    return max(1, min(parsed, MAX_TOP_K))


def parse_hit(raw: Any) -> KnowledgeHit | None:
    if not isinstance(raw, dict):
        return None
    raw_meta = raw.get("meta")
    meta: dict[str, Any] = raw_meta if isinstance(raw_meta, dict) else {}
    text = _as_text(raw.get("text"))
    if len(text) > _HIT_TEXT_LIMIT:
        text = text[:_HIT_TEXT_LIMIT].rstrip() + "…"
    return KnowledgeHit(
        chunk_id=_as_int(raw.get("chunk_id")),
        kb_id=_as_int(raw.get("kb_id")),
        kb_name=_as_text(raw.get("kb_name")),
        doc_id=_as_int(raw.get("doc_id")),
        title=_as_text(raw.get("title")) or _as_text(raw.get("path")),
        path=_as_text(raw.get("path")),
        score=_as_float(raw.get("score")),
        text=text,
        page=_as_int(meta.get("page")),
        heading=_as_text(meta.get("heading")),
        preview_url=_as_text(raw.get("preview_url")),
    )


def parse_search_response(payload: Any) -> KnowledgeSearchResult:
    if not isinstance(payload, dict):
        raise KnowledgeBaseError("知识库返回了无法解析的结果")
    raw_hits = payload.get("hits")
    hits = [
        hit
        for hit in (
            parse_hit(item) for item in (raw_hits if isinstance(raw_hits, list) else [])
        )
        if hit is not None
    ]
    return KnowledgeSearchResult(took_ms=_as_int(payload.get("took_ms")), hits=hits)


def _describe_http_error(exc: httpx.HTTPStatusError) -> str:
    status = exc.response.status_code
    if status in (401, 403):
        return "没有访问知识库的权限，请重新登录后再试"
    if status == 404:
        return "知识库不存在或已被删除"
    detail = ""
    try:
        body = exc.response.json()
        if isinstance(body, dict):
            detail = _as_text(body.get("detail")) or _as_text(body.get("message"))
    except ValueError:
        detail = exc.response.text.strip()[:200]
    return f"知识库服务返回 {status}" + (f"：{detail}" if detail else "")


async def search_knowledge_bases(
    query: str,
    *,
    registry_token: str | None,
    kb_ids: list[int] | None = None,
    top_k: int = DEFAULT_TOP_K,
    registry_url: str | None = None,
) -> KnowledgeSearchResult:
    """调 blade_hub `POST /api/kb/search`（跨库；`kb_ids` 非空时收窄到这些库）。"""
    base_url = normalized_registry_url(registry_url)
    if not registry_enabled(base_url):
        raise KnowledgeBaseError("当前环境没有接入 Blade Hub，无法检索知识库")
    if not registry_token:
        raise KnowledgeBaseError("缺少访问知识库的用户凭证")
    text = query.strip()
    if not text:
        raise KnowledgeBaseError("检索内容不能为空")

    body: dict[str, Any] = {
        "q": text,
        "top_k": top_k,
        "mode": "hybrid",
        "rerank": True,
    }
    if kb_ids:
        body["kb_ids"] = list(kb_ids)

    try:
        async with httpx.AsyncClient(
            verify=get_ssl_verify(), timeout=httpx.Timeout(_TIMEOUT_SECONDS)
        ) as client:
            response = await client.post(
                f"{base_url}/api/kb/search",
                json=body,
                headers=registry_auth_headers(registry_token),
            )
            response.raise_for_status()
            payload = response.json()
    except httpx.HTTPStatusError as exc:
        raise KnowledgeBaseError(_describe_http_error(exc)) from exc
    except httpx.TimeoutException as exc:
        raise KnowledgeBaseError("知识库检索超时，请稍后再试") from exc
    except httpx.HTTPError as exc:
        raise KnowledgeBaseError(f"连接知识库服务失败：{exc}") from exc
    except ValueError as exc:
        raise KnowledgeBaseError("知识库返回了无法解析的结果") from exc
    return parse_search_response(payload)


async def list_knowledge_bases(
    *,
    registry_token: str | None,
    registry_url: str | None = None,
) -> list[KnowledgeBaseInfo]:
    """调 blade_hub `GET /api/kb`，返回当前用户可见的库。失败时抛 KnowledgeBaseError。"""
    base_url = normalized_registry_url(registry_url)
    if not registry_enabled(base_url):
        raise KnowledgeBaseError("当前环境没有接入 Blade Hub，无法读取知识库列表")
    if not registry_token:
        raise KnowledgeBaseError("缺少访问知识库的用户凭证")
    try:
        async with httpx.AsyncClient(
            verify=get_ssl_verify(), timeout=httpx.Timeout(_TIMEOUT_SECONDS)
        ) as client:
            response = await client.get(
                f"{base_url}/api/kb", headers=registry_auth_headers(registry_token)
            )
            response.raise_for_status()
            payload = response.json()
    except httpx.HTTPStatusError as exc:
        raise KnowledgeBaseError(_describe_http_error(exc)) from exc
    except httpx.HTTPError as exc:
        raise KnowledgeBaseError(f"连接知识库服务失败：{exc}") from exc
    except ValueError as exc:
        raise KnowledgeBaseError("知识库返回了无法解析的结果") from exc
    items = payload.get("items") if isinstance(payload, dict) else None
    result: list[KnowledgeBaseInfo] = []
    for item in items if isinstance(items, list) else []:
        if not isinstance(item, dict):
            continue
        kb_id = _as_int(item.get("id"))
        if kb_id is None:
            continue
        result.append(
            KnowledgeBaseInfo(
                id=kb_id,
                name=_as_text(item.get("name")) or f"知识库 #{kb_id}",
                description=_as_text(item.get("description")),
            )
        )
    return result


def format_hit_line(hit: KnowledgeHit, index: int) -> str:
    """`[n] 《kb_name》title (p.page)：text`——模型引用角标 [n] 就对应这里的编号。"""
    head = f"[{index}] "
    if hit.kb_name:
        head += f"《{hit.kb_name}》"
    head += hit.title or "未命名文档"
    if hit.page is not None:
        head += f" (p.{hit.page})"
    return f"{head}：{hit.text}"


def format_hits_for_model(hits: list[KnowledgeHit]) -> str:
    return "\n".join(
        format_hit_line(hit, index) for index, hit in enumerate(hits, start=1)
    )


def hits_to_payload(hits: list[KnowledgeHit]) -> list[dict[str, Any]]:
    return [hit.to_payload(index) for index, hit in enumerate(hits, start=1)]


def kb_names_from_hits(hits: list[KnowledgeHit]) -> list[str]:
    names: list[str] = []
    for hit in hits:
        if hit.kb_name and hit.kb_name not in names:
            names.append(hit.kb_name)
    return names


def build_search_tool_output(
    hits: list[KnowledgeHit],
    *,
    query: str,
    kb_ids: list[int],
    took_ms: int | None = None,
) -> str:
    """kb_search 工具的输出：一份 JSON 同时给模型和前端。

    模型看 `hits[].n/kb_name/title/page/text`，引用时写 [n]；前端用同一份 hits
    渲染检索卡片。ba 的工具结果只有一条 output 字符串，没有单独给前端的结构化
    通道（WebSearch 也是这么做的），所以不再重复放一份编号文本。
    """
    names = kb_names_from_hits(hits)
    scope = "、".join(f"《{name}》" for name in names) if names else "知识库"
    if hits:
        summary = f"在{scope}检索到 {len(hits)} 条相关内容，回答时引用请标注 [n]。"
    else:
        summary = (
            "没有检索到相关内容，可以换个说法再试，或告诉用户知识库里没有这方面资料。"
        )
    payload: dict[str, Any] = {
        "summary": summary,
        "query": query,
        "kb_ids": kb_ids,
        "hits": hits_to_payload(hits),
    }
    if took_ms is not None:
        payload["took_ms"] = took_ms
    return json.dumps(payload, ensure_ascii=False)


def build_turn_note(
    *,
    kb_ids: list[int],
    kb_names: dict[int, str],
    query: str,
    hits: list[KnowledgeHit] | None,
    error: str | None = None,
) -> str:
    """用户 @ 了知识库时前置在这一轮消息前的说明。

    预检索结果原样给模型（编号与工具输出一致），并交代：优先依据检索结果、
    引用标注 [n]、不够可再调 kb_search。所有插值都做了 HTML 转义，避免知识库
    内容里的尖括号伪装成标签。
    """
    labels = [
        f"《{html.escape(kb_names.get(kb_id) or f'知识库 #{kb_id}')}》(id={kb_id})"
        for kb_id in kb_ids
    ]
    lines = [
        "<knowledge_base_context>",
        f"用户为这条消息指定了知识库：{'、'.join(labels)}。",
    ]
    if error:
        lines.append(f"系统已尝试用用户原话预检索，但失败了：{html.escape(error)}")
        lines.append("请直接调用 kb_search 重试；仍然失败就如实告诉用户。")
    elif not hits:
        lines.append(
            f"系统已用用户原话「{html.escape(query.strip())}」预检索，没有命中。"
        )
        lines.append("可以改写检索词再调 kb_search 试几次；确实没有就如实告诉用户。")
    else:
        lines.append(
            f"系统已用用户原话「{html.escape(query.strip())}」预检索，命中 {len(hits)} 条："
        )
        lines.append("<results>")
        lines.append(html.escape(format_hits_for_model(hits)))
        lines.append("</results>")
    lines.append(
        "回答时优先依据检索结果，引用到哪条就在句末标注对应的 [n]；"
        "检索结果不够回答问题时，可以改写检索词再调用 kb_search（不传 kb_ids 就默认在上面这些库里搜）。"
    )
    lines.append("</knowledge_base_context>")
    return "\n".join(lines)
