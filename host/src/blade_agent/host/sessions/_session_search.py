"""Two-stage session search: SQL title match + bounded JSONL content scan.

设计要点见 docs/specs/260509-session-pin-search-delete/design.md。

阶段 1：在 SQLite 上对 ``intent`` 做 ``LIKE`` 大小写不敏感匹配（廉价）。
阶段 2：对未在阶段 1 命中、最近活跃的若干会话，扫描其 ``session.jsonl``
        的消息文本（昂贵，因此严格限量）。

命中后会附带一个高亮片段（snippet），供前端在会话项下方展示
"…关键词…" 的命中预览，类似浏览器搜索条目的匹配显示。
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

from ._index_serialization import row_to_info as _row_to_info
from .history import MESSAGE_BEARING_KINDS, _extract_text
from .index import SessionIndex, SessionInfo, _escape_like_prefix

# 候选数量上限：阶段 2 最多扫描这么多个未命中标题的会话。超出的会话即使内容
# 命中也不会出现在搜索结果里。配合 ``content_match_truncated`` 标志告知前端。
CONTENT_SCAN_CANDIDATE_CAP = 200

# 单个会话 JSONL 最多读取的字节数。超过这个量级的会话主要是工具调用产物，
# 标题命中已经够用；继续扫只会拖慢请求。
CONTENT_SCAN_BYTES_PER_SESSION = 2 * 1024 * 1024

# ``q`` 长度上限。超过截断，避免恶意大字符串拖慢 LIKE。
MAX_QUERY_LENGTH = 200

# Snippet 关键词前的字符数：把关键词放在靠前位置，确保 sidebar 单行/双行
# 截断时仍能看到高亮。中英文都按字符算。
SNIPPET_LEAD_CHARS = 10
# Snippet 关键词后的字符数：留足上下文，但不至于溢出 sidebar 两行。
SNIPPET_TRAIL_CHARS = 50
# Snippet 总长度硬上限，防止极端长行炸 UI。
SNIPPET_MAX_CHARS = 100

_WHITESPACE_RE = re.compile(r"\s+")
_ELLIPSIS = "…"


@dataclass(frozen=True, slots=True)
class SnippetInfo:
    """命中片段：role 是消息角色（user/assistant 等），text 是已截窗的预览。"""

    role: str
    text: str


@dataclass(frozen=True, slots=True)
class SearchMatch:
    """一次搜索里某个会话的命中信息。``snippet`` 仅在 field='content' 时有值。"""

    field: Literal["title", "content"]
    snippet: SnippetInfo | None = None


@dataclass(frozen=True, slots=True)
class SessionSearchHit:
    info: SessionInfo
    match: SearchMatch


@dataclass(frozen=True, slots=True)
class SessionSearchResult:
    hits: list[SessionSearchHit]
    total: int
    content_match_truncated: bool


def normalize_query(q: str | None) -> str:
    """统一处理 q：去空白、截断到上限、转小写后返回。空字符串视作未传 q。"""
    if not q:
        return ""
    text = q.strip()
    if not text:
        return ""
    if len(text) > MAX_QUERY_LENGTH:
        text = text[:MAX_QUERY_LENGTH]
    return text


def make_snippet(
    text: str,
    q_lower: str,
    *,
    lead: int = SNIPPET_LEAD_CHARS,
    trail: int = SNIPPET_TRAIL_CHARS,
) -> str:
    """对一段命中文本提取关键词附近的预览。

    把关键词放在靠前位置（保留 ``lead`` 字符上文，``trail`` 字符下文），
    便于侧栏窄容器单行/双行截断时仍能看到高亮。

    - 按字符（非字节）截窗
    - 把所有空白塌缩成单空格
    - 两端按需补省略号
    - 总长度不超过 SNIPPET_MAX_CHARS
    """
    if not text or not q_lower:
        return ""
    collapsed = _WHITESPACE_RE.sub(" ", text).strip()
    if not collapsed:
        return ""
    lower = collapsed.lower()
    idx = lower.find(q_lower)
    if idx < 0:
        return collapsed[:SNIPPET_MAX_CHARS]
    start = max(0, idx - lead)
    end = min(len(collapsed), idx + len(q_lower) + trail)
    snippet = collapsed[start:end]
    if start > 0:
        snippet = _ELLIPSIS + snippet
    if end < len(collapsed):
        snippet = snippet + _ELLIPSIS
    if len(snippet) > SNIPPET_MAX_CHARS:
        snippet = snippet[:SNIPPET_MAX_CHARS] + _ELLIPSIS
    return snippet


def _title_match_query(
    index: SessionIndex,
    *,
    user_id: str | None,
    template_id_prefix: str | None,
    q_lower: str,
    limit: int | None,
    offset: int,
) -> list[SessionInfo]:
    """阶段 1：直接走 SQLite，对 ``intent`` 做 LIKE 大小写不敏感匹配。"""
    where_clause, params = SessionIndex._build_filters(  # type: ignore[attr-defined]
        user_id, template_id_prefix
    )
    like_pattern = f"%{_escape_like_prefix(q_lower)}%"
    title_condition = r"LOWER(intent) LIKE ? ESCAPE '\'"
    if where_clause:
        where_clause = f"{where_clause} AND {title_condition}"
    else:
        where_clause = f" WHERE {title_condition}"
    params = list(params) + [like_pattern]

    query = (
        f"SELECT {SessionIndex._SELECT_COLUMNS} FROM sessions{where_clause}"  # type: ignore[attr-defined]
        " ORDER BY is_pinned DESC, pinned_at DESC, created_at DESC"
    )
    sql_params: list[object] = list(params)
    if limit is not None:
        query += " LIMIT ? OFFSET ?"
        sql_params.extend((limit, offset))
    with index._lock:  # type: ignore[attr-defined]
        rows = index._conn.execute(query, sql_params).fetchall()  # type: ignore[attr-defined]
    return [_row_to_info(row, legacy_checker=index._legacy_checker) for row in rows]  # type: ignore[attr-defined]


def _title_match_count(
    index: SessionIndex,
    *,
    user_id: str | None,
    template_id_prefix: str | None,
    q_lower: str,
) -> int:
    where_clause, params = SessionIndex._build_filters(  # type: ignore[attr-defined]
        user_id, template_id_prefix
    )
    like_pattern = f"%{_escape_like_prefix(q_lower)}%"
    title_condition = r"LOWER(intent) LIKE ? ESCAPE '\'"
    if where_clause:
        where_clause = f"{where_clause} AND {title_condition}"
    else:
        where_clause = f" WHERE {title_condition}"
    params = list(params) + [like_pattern]
    with index._lock:  # type: ignore[attr-defined]
        row = index._conn.execute(  # type: ignore[attr-defined]
            f"SELECT COUNT(*) FROM sessions{where_clause}", params
        ).fetchone()
    return int(row[0]) if row is not None else 0


def _content_scan_candidates(
    index: SessionIndex,
    *,
    user_id: str | None,
    template_id_prefix: str | None,
    q_lower: str,
    cap: int,
) -> list[SessionInfo]:
    """阶段 2 候选：未在阶段 1 命中标题、按 updated_at DESC 取的最近若干会话。"""
    where_clause, params = SessionIndex._build_filters(  # type: ignore[attr-defined]
        user_id, template_id_prefix
    )
    like_pattern = f"%{_escape_like_prefix(q_lower)}%"
    not_title_condition = r"LOWER(intent) NOT LIKE ? ESCAPE '\'"
    if where_clause:
        where_clause = f"{where_clause} AND {not_title_condition}"
    else:
        where_clause = f" WHERE {not_title_condition}"
    params = list(params) + [like_pattern]
    query = (
        f"SELECT {SessionIndex._SELECT_COLUMNS} FROM sessions{where_clause}"  # type: ignore[attr-defined]
        " ORDER BY updated_at DESC LIMIT ?"
    )
    sql_params = list(params) + [cap + 1]
    with index._lock:  # type: ignore[attr-defined]
        rows = index._conn.execute(query, sql_params).fetchall()  # type: ignore[attr-defined]
    return [_row_to_info(row, legacy_checker=index._legacy_checker) for row in rows]  # type: ignore[attr-defined]


def _session_history_path(workspace: Path, session_id: str) -> Path:
    return workspace / session_id / ".blade" / "history" / "session.jsonl"


def _scan_jsonl_for_match(
    path: Path,
    q_lower: str,
    byte_budget: int,
) -> SnippetInfo | None:
    """流式读 ``session.jsonl``，命中时返回带 role 的 snippet。

    每读一行就解析 JSON，取出可能含用户/助手文字的 entry，再调用
    ``_extract_text`` 抽出纯文本与 q_lower 做包含匹配。命中后立即
    构造截窗 snippet 返回；byte_budget 用尽则提前退出（None）。
    """
    if not path.exists():
        return None
    bytes_read = 0
    try:
        with path.open("r", encoding="utf-8") as fp:
            for line in fp:
                bytes_read += len(line.encode("utf-8", errors="ignore"))
                stripped = line.strip()
                if not stripped:
                    continue
                try:
                    raw: dict[str, Any] = json.loads(stripped)
                except (TypeError, ValueError):
                    continue
                kind = raw.get("kind", "")
                if kind not in MESSAGE_BEARING_KINDS:
                    if bytes_read >= byte_budget:
                        return None
                    continue
                message = raw.get("message")
                if isinstance(message, dict):
                    text = _extract_text(message.get("content", ""))
                    role = str(message.get("role") or "user")
                else:
                    text = _extract_text(raw.get("content", ""))
                    role = "user"
                if text and q_lower in text.lower():
                    snippet_text = make_snippet(text, q_lower)
                    if snippet_text:
                        return SnippetInfo(role=role, text=snippet_text)
                if bytes_read >= byte_budget:
                    return None
    except OSError:
        return None
    return None


def search_sessions(
    *,
    workspace: Path,
    index: SessionIndex,
    user_id: str | None,
    template_id_prefix: str | None,
    q: str,
    limit: int,
    offset: int,
) -> SessionSearchResult:
    """两阶段搜索入口。q 已经被调用方判定为非空。"""
    q_lower = q.lower()

    # 阶段 1：标题命中。直接覆盖 limit/offset。
    # 注意：即使标题命中已经填满当前页，仍需要进入阶段 2 才能算出准确的 total，
    # 因为前端分页通过 (loaded < total) 判定是否继续加载下一页。
    title_total = _title_match_count(
        index,
        user_id=user_id,
        template_id_prefix=template_id_prefix,
        q_lower=q_lower,
    )
    title_items = _title_match_query(
        index,
        user_id=user_id,
        template_id_prefix=template_id_prefix,
        q_lower=q_lower,
        limit=limit,
        offset=offset,
    )

    # 阶段 2：扫描候选。
    candidates = _content_scan_candidates(
        index,
        user_id=user_id,
        template_id_prefix=template_id_prefix,
        q_lower=q_lower,
        cap=CONTENT_SCAN_CANDIDATE_CAP,
    )
    truncated = len(candidates) > CONTENT_SCAN_CANDIDATE_CAP
    if truncated:
        candidates = candidates[:CONTENT_SCAN_CANDIDATE_CAP]

    content_hits: list[SessionSearchHit] = []
    for candidate in candidates:
        snippet = _scan_jsonl_for_match(
            _session_history_path(workspace, candidate.id),
            q_lower,
            CONTENT_SCAN_BYTES_PER_SESSION,
        )
        if snippet is not None:
            content_hits.append(
                SessionSearchHit(
                    info=candidate,
                    match=SearchMatch(field="content", snippet=snippet),
                )
            )

    total = title_total + len(content_hits)

    # 标题命中也生成截窗 snippet：即使会话项的标题被 UI 单行截断把关键词砍掉，
    # snippet 行 ``…关键词…`` 依然把高亮直接呈现在用户眼前。
    title_hits: list[SessionSearchHit] = []
    for info in title_items:
        title_snippet_text = make_snippet(info.intent, q_lower)
        title_snippet = (
            SnippetInfo(role="title", text=title_snippet_text)
            if title_snippet_text
            else None
        )
        title_hits.append(
            SessionSearchHit(
                info=info,
                match=SearchMatch(field="title", snippet=title_snippet),
            )
        )

    # 拼装当前页：概念上 combined = title_hits_all + content_hits，按 offset/limit
    # 切片得当前页。title_items 已经应用过 SQL LIMIT/OFFSET，覆盖
    # combined[offset : offset + len(title_items)]。剩余位置从 content_hits 切。
    content_offset = max(0, offset - title_total)
    take_from_content = max(0, limit - len(title_hits))
    content_slice = content_hits[content_offset : content_offset + take_from_content]
    combined = list(title_hits) + content_slice

    return SessionSearchResult(
        hits=combined,
        total=total,
        content_match_truncated=truncated,
    )
