"""History-derived helpers for prompt/context construction."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
import json
import re
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from blade_agent.core.protocols.history import HistoryStore

from .history import JsonlHistoryStore
from .mode_helpers import is_planning_enter, is_planning_exit

LLM_CONTEXT_KINDS = frozenset(
    {
        "message",
        "context",
        "planning_summary",
        "compaction",
        "ask_user_answer",
        "tool_result",
    }
)
TOOL_RESULT_ARCHIVE_KIND = "tool_result_archive"
IMAGE_PART_INDICES_FIELD = "_image_part_indices"
_IMAGE_PART_TYPES = frozenset({"image_url", "image"})

DEPRECATED_PREFIX = "[已作废 · whatif 重跑] "

_SYNTHETIC_INTERRUPT_TOOL_CONTENT = json.dumps(
    {"error": "执行已被中止（用户选择了停止）。"},
    ensure_ascii=False,
)

_LEADING_TIMESTAMP_RE = re.compile(
    r"^\[[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:Z|[+-][0-9]{2}:[0-9]{2})\]"
)
_FIXED_OFFSET_RE = re.compile(r"^([+-])([0-9]{2}):?([0-9]{2})$")
_LEGACY_INPUT_TIME_HUMAN_RE = re.compile(
    r"当前输入时间[：:]\s*([0-9]{4}-[0-9]{2}-[0-9]{2})[ T]([0-9]{2}:[0-9]{2}:[0-9]{2})\s+([A-Za-z0-9_./+-]+)\s+\(UTC([+-][0-9]{2}:[0-9]{2})\)"
)
_LEGACY_ATTACHMENT_DATA_MARKER = "\n\n附加数据与文件：\n"
_SYNTHETIC_SYSTEM_USER_PREFIXES = (
    "<system-reminder>",
    "<system-notification>",
    "<compaction-summary>",
    "<compaction_summary",
    "<planning-summary>",
)


def _resolve_timezone(tz_name: str | None) -> timezone | ZoneInfo | None:
    if not isinstance(tz_name, str):
        return None
    trimmed = tz_name.strip()
    if not trimmed:
        return None
    if trimmed in {"UTC", "Etc/UTC", "Z"}:
        return timezone.utc
    match = _FIXED_OFFSET_RE.match(trimmed)
    if match:
        sign, hours_s, minutes_s = match.groups()
        hours, minutes = int(hours_s), int(minutes_s)
        if hours <= 23 and minutes <= 59:
            delta = timedelta(hours=hours, minutes=minutes)
            return timezone(-delta if sign == "-" else delta)
    try:
        return ZoneInfo(trimmed)
    except (ZoneInfoNotFoundError, ValueError):
        return None


def _format_frozen_timestamp(raw_ts: Any, tz_name: Any = None) -> str:
    if not isinstance(raw_ts, str):
        return ""
    trimmed = raw_ts.strip()
    if not trimmed:
        return ""
    normalized = trimmed[:-1] + "+00:00" if trimmed.endswith(("Z", "z")) else trimmed
    has_non_utc_offset = (
        not trimmed.endswith(("Z", "z"))
        and len(trimmed) > 10
        and ("+" in trimmed[10:] or "-" in trimmed[10:])
    )
    try:
        parsed = datetime.fromisoformat(normalized)
    except ValueError:
        return ""
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    tz_obj = _resolve_timezone(tz_name if isinstance(tz_name, str) else None)
    if tz_obj is not None:
        parsed = parsed.astimezone(tz_obj)
    elif not has_non_utc_offset:
        parsed = parsed.astimezone(timezone.utc)
    return f"[{parsed.replace(microsecond=0).isoformat(timespec='seconds')}]"


def _parse_legacy_input_time_from_text(text: str) -> tuple[str, str] | None:
    idx = text.rfind(_LEGACY_ATTACHMENT_DATA_MARKER)
    if idx >= 0:
        raw_json = text[idx + len(_LEGACY_ATTACHMENT_DATA_MARKER) :].strip()
        end = raw_json.find("\n</")
        if end >= 0:
            raw_json = raw_json[:end].strip()
        try:
            wrapper = json.loads(raw_json)
        except ValueError:
            wrapper = None
        data = wrapper.get("data") if isinstance(wrapper, dict) else None
        if isinstance(data, dict):
            received_at = data.get("receivedAt")
            if isinstance(received_at, str) and received_at.strip():
                tz_name = data.get("timeZone")
                return received_at, tz_name if isinstance(tz_name, str) else ""
    match = _LEGACY_INPUT_TIME_HUMAN_RE.search(text)
    if match:
        date_s, time_s, tz_name, offset_s = match.groups()
        return f"{date_s}T{time_s}{offset_s}", tz_name
    return None


def _collect_legacy_input_times(entries: list[dict[str, Any]]) -> dict[str, tuple[str, str]]:
    result: dict[str, tuple[str, str]] = {}
    for entry in entries:
        if entry.get("kind") != "context":
            continue
        source = entry.get("source")
        if not isinstance(source, dict) or source.get("kind") != "application-text" or source.get("key") != "pa:input-time":
            continue
        source_data = source.get("data")
        request_id = source_data.get("input_request_id") if isinstance(source_data, dict) else None
        if not isinstance(request_id, str) or not request_id:
            continue
        data = entry.get("data")
        text = data.get("full_content") if isinstance(data, dict) and isinstance(data.get("full_content"), str) else ""
        if not text:
            msg = entry.get("message")
            text = msg.get("content") if isinstance(msg, dict) and isinstance(msg.get("content"), str) else ""
        parsed = _parse_legacy_input_time_from_text(text)
        if parsed is not None:
            result[request_id] = parsed
    return result


def _extract_attachment_input_time(attachments: Any) -> tuple[str, str] | None:
    if not isinstance(attachments, list):
        return None
    for item in attachments:
        if not isinstance(item, dict) or item.get("id") != "pa:input-time":
            continue
        data = item.get("data")
        if isinstance(data, dict) and isinstance(data.get("receivedAt"), str) and data["receivedAt"].strip():
            tz_name = data.get("timeZone")
            return data["receivedAt"], tz_name if isinstance(tz_name, str) else ""
        content = item.get("content")
        if isinstance(content, str):
            parsed = _parse_legacy_input_time_from_text(content)
            if parsed is not None:
                return parsed
    return None


def _prepend_header_to_content(content: Any, header: str) -> Any:
    if not header:
        return content
    if isinstance(content, str):
        if _LEADING_TIMESTAMP_RE.match(content.strip()):
            return content
        return header if not content else f"{header}\n{content}"
    if isinstance(content, list):
        if content:
            first = content[0]
            if isinstance(first, dict) and first.get("type") == "text":
                first_text = first.get("text")
                if isinstance(first_text, str) and _LEADING_TIMESTAMP_RE.match(first_text.strip()):
                    return content
        return [{"type": "text", "text": header}, *content]
    return content


class ContextBuilder:
    """Build host-level derived context from a pure history store."""

    def __init__(self, store: HistoryStore) -> None:
        self._store = store

    def branch_entries(self, *, branch_tip: str | None = None) -> list[dict[str, Any]]:
        """Raw branch entries before folding, including ones the model no longer sees.

        Callers that decide state from history rather than from the visible
        slice (Context projection) need the pre-fold view: a compacted-away
        Context entry still counts as already published.
        """
        if isinstance(self._store, JsonlHistoryStore):
            return self._store.branch_records(branch_tip=branch_tip)
        return self._store.entries(branch_tip=branch_tip)

    def context_state_entries(self, *, branch_tip: str | None = None) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
        raw = self.branch_entries(branch_tip=branch_tip)
        return raw, self._fold_context_entries(raw)

    def build_llm_context(
        self,
        *,
        branch_tip: str | None = None,
    ) -> list[dict[str, Any]]:
        return self.build_llm_context_from_entries(
            self.build_llm_context_entries(branch_tip=branch_tip),
            branch_tip=branch_tip,
        )

    def build_llm_context_from_entries(
        self,
        visible_entries: list[dict[str, Any]],
        *,
        branch_tip: str | None = None,
    ) -> list[dict[str, Any]]:
        """Convert already-folded entries through the canonical LLM view.

        Compaction and the normal request path must not maintain separate
        entry-to-message converters.  ``visible_entries`` is the result of
        ``build_llm_context_entries``; this method only applies the same
        branch-scoped deprecation and tool-sequence repair as the live path.
        """
        messages = self._entries_to_messages(
            visible_entries,
            include_non_root_synthetic=False,
            deprecated_ids=self._deprecated_ids(branch_tip=branch_tip),
        )
        return self._repair_openai_tool_sequences(messages)

    def _deprecated_ids(self, *, branch_tip: str | None = None) -> frozenset[str]:
        """Read deprecated set via the optional HistoryStore.deprecated_ids() hook.

        Older store implementations without the method are treated as having no
        deprecated entries. Stores that don't yet accept `branch_tip` fall back
        to the global set (legacy behavior preserved).
        """
        hook = getattr(self._store, "deprecated_ids", None)
        if not callable(hook):
            return frozenset()
        try:
            result = hook(branch_tip=branch_tip)
        except TypeError:
            result = hook()
        if isinstance(result, frozenset):
            return result
        if isinstance(result, (set, list, tuple)):
            return frozenset(x for x in result if isinstance(x, str))
        return frozenset()

    def build_llm_context_entries(
        self,
        *,
        branch_tip: str | None = None,
    ) -> list[dict[str, Any]]:
        entries = self._fold_context_entries(self.branch_entries(branch_tip=branch_tip))
        if isinstance(self._store, JsonlHistoryStore):
            return self._store.materialize_entries(entries)
        return entries

    def _fold_context_entries(self, entries: list[dict[str, Any]]) -> list[dict[str, Any]]:
        if not entries:
            return []

        intermediate = self._apply_planning_folding(entries)
        archived_by_entry_id, archived_by_tool_call_id, superseded_context_ids = (
            self._collect_archived_tool_results(intermediate)
        )
        folded = self._apply_compaction_folding(intermediate)
        archived = self._apply_tool_result_archives(
            folded,
            archived_by_entry_id=archived_by_entry_id,
            archived_by_tool_call_id=archived_by_tool_call_id,
            superseded_context_ids=superseded_context_ids,
        )
        return self._root_context_entries(archived)

    def build_child_llm_context(
        self,
        *,
        child_loop_name: str,
        parent_history_snapshot: list[dict[str, Any]],
        initial_user_prompt: str,
    ) -> list[dict[str, Any]]:
        all_entries = getattr(self._store, "all_entries", None)
        raw_entries = (
            all_entries()
            if callable(all_entries)
            else self._store.entries()
        )
        archive_entries = [
            entry
            for entry in raw_entries
            if str(entry.get("kind") or "message") == TOOL_RESULT_ARCHIVE_KIND
        ]
        child_entries = [
            entry
            for entry in raw_entries
            if str(entry.get("loop_name") or "root") == child_loop_name
            and str(entry.get("kind") or "message")
            in LLM_CONTEXT_KINDS
        ]
        child_context_entries = [
            entry for entry in child_entries if entry.get("kind") == "context"
        ]
        child_interaction_entries = [
            entry for entry in child_entries if entry.get("kind") != "context"
        ]
        child_context_messages = self._entries_to_messages(
            child_context_entries,
            include_non_root_synthetic=True,
        )
        child_messages = self._entries_to_messages(
            self._apply_tool_result_archives(
                [*child_interaction_entries, *archive_entries]
            ),
            include_non_root_synthetic=True,
        )
        merged = [
            *[dict(message) for message in parent_history_snapshot],
            *child_context_messages,
            {"role": "user", "content": initial_user_prompt},
            *child_messages,
        ]
        return self._repair_openai_tool_sequences(merged)

    def _apply_planning_folding(
        self,
        entries: list[dict[str, Any]],
    ) -> list[dict[str, Any]]:
        compressed_enter_ids: set[str] = set()
        for index, entry in enumerate(entries):
            if not is_planning_enter(entry):
                continue
            enter_id = entry.get("id")
            if not isinstance(enter_id, str):
                continue
            slice_end = next(
                (
                    offset
                    for offset, candidate in enumerate(entries[index + 1 :], start=index + 1)
                    if is_planning_enter(candidate)
                ),
                len(entries),
            )
            segment = entries[index + 1 : slice_end]
            has_exit = any(is_planning_exit(candidate) for candidate in segment)
            has_summary = any(
                candidate.get("kind") == "planning_summary"
                for candidate in segment
            )
            if has_exit and has_summary:
                compressed_enter_ids.add(enter_id)

        result: list[dict[str, Any]] = []
        in_compressed = False
        for entry in entries:
            kind = entry.get("kind")
            if is_planning_enter(entry):
                if entry.get("id") in compressed_enter_ids:
                    in_compressed = True
                continue
            if is_planning_exit(entry):
                in_compressed = False
                continue
            if kind == TOOL_RESULT_ARCHIVE_KIND:
                result.append(entry)
                continue
            if in_compressed and kind in {"message", "compaction"}:
                continue
            if kind in LLM_CONTEXT_KINDS:
                result.append(entry)
        return result

    @staticmethod
    def _root_context_entries(entries: list[dict[str, Any]]) -> list[dict[str, Any]]:
        # 子 loop（Agent/Fork 工具产生的子 agent_loop）的 raw assistant/tool 消息只属于它自己的
        # LLM 上下文，bubble 回 root 的产物是合成 tool_result（在
        # `_entries_to_messages` 里挂回 root 的 tool_call）。如果不在这里按
        # loop_name 过滤，子 loop 的原始消息会插在 root 的 tool_use 和合成
        # tool_result 中间，把配对打散，触发 Anthropic 400
        # ("unexpected tool_use_id found in tool_result blocks")。
        return [
            entry
            for entry in entries
            if str(entry.get("loop_name") or "root") == "root"
        ]

    @staticmethod
    def _apply_tool_result_archives(
        entries: list[dict[str, Any]],
        *,
        archived_by_entry_id: dict[str, str] | None = None,
        archived_by_tool_call_id: dict[str, str] | None = None,
        superseded_context_ids: set[str] | None = None,
    ) -> list[dict[str, Any]]:
        if (
            archived_by_entry_id is None
            or archived_by_tool_call_id is None
            or superseded_context_ids is None
        ):
            archived_by_entry_id, archived_by_tool_call_id, superseded_context_ids = (
                ContextBuilder._collect_archived_tool_results(entries)
            )
        if not archived_by_entry_id and not archived_by_tool_call_id and not superseded_context_ids:
            return [
                entry
                for entry in entries
                if str(entry.get("kind") or "message") != TOOL_RESULT_ARCHIVE_KIND
            ]

        result: list[dict[str, Any]] = []
        for entry in entries:
            kind = str(entry.get("kind") or "message")
            if kind == TOOL_RESULT_ARCHIVE_KIND:
                continue
            entry_id = entry.get("id")
            if kind == "context" and isinstance(entry_id, str) and entry_id in superseded_context_ids:
                continue
            message = entry.get("message")
            if kind == "context" and isinstance(message, dict) and isinstance(entry_id, str) and entry_id in archived_by_entry_id:
                result.append(
                    {
                        **entry,
                        "message": {
                            **message,
                            "content": archived_by_entry_id[entry_id],
                        },
                    }
                )
                continue
            if isinstance(message, dict) and message.get("role") == "tool":
                if isinstance(entry_id, str) and entry_id in archived_by_entry_id:
                    result.append(
                        {
                            **entry,
                            "message": {
                                **message,
                                "content": archived_by_entry_id[entry_id],
                            },
                        }
                    )
                    continue
                tool_call_id = message.get("tool_call_id")
                if isinstance(tool_call_id, str) and tool_call_id in archived_by_tool_call_id:
                    result.append(
                        {
                            **entry,
                            "message": {
                                **message,
                                "content": archived_by_tool_call_id[tool_call_id],
                            },
                        }
                    )
                    continue
            if kind == "tool_result":
                payload = entry.get("data")
                if isinstance(payload, dict):
                    if isinstance(entry_id, str) and entry_id in archived_by_entry_id:
                        result.append(
                            {
                                **entry,
                                "data": {
                                    **payload,
                                    "content": archived_by_entry_id[entry_id],
                                },
                            }
                        )
                        continue
                    tool_call_id = payload.get("tool_call_id")
                    if isinstance(tool_call_id, str) and tool_call_id in archived_by_tool_call_id:
                        result.append(
                            {
                                **entry,
                                "data": {
                                    **payload,
                                    "content": archived_by_tool_call_id[tool_call_id],
                                },
                            }
                        )
                        continue
            result.append(entry)
        return result

    @staticmethod
    def _collect_archived_tool_results(
        entries: list[dict[str, Any]],
    ) -> tuple[dict[str, str], dict[str, str], set[str]]:
        archived_by_entry_id: dict[str, str] = {}
        archived_by_tool_call_id: dict[str, str] = {}
        superseded_context_ids: set[str] = set()
        for entry in entries:
            if str(entry.get("kind") or "message") not in {TOOL_RESULT_ARCHIVE_KIND, "compaction"}:
                continue
            data = entry.get("data")
            if not isinstance(data, dict):
                continue
            superseded_list = data.get("superseded_context_entry_ids")
            if isinstance(superseded_list, list):
                for cid in superseded_list:
                    if isinstance(cid, str) and cid:
                        superseded_context_ids.add(cid)
            archived_tool_calls = data.get("archived_tool_calls")
            if not isinstance(archived_tool_calls, list):
                continue
            for item in archived_tool_calls:
                if not isinstance(item, dict):
                    continue
                entry_id = item.get("entry_id")
                tool_call_id = item.get("tool_call_id")
                replacement_content = item.get("replacement_content")
                if not isinstance(replacement_content, str):
                    continue
                if isinstance(entry_id, str) and entry_id:
                    archived_by_entry_id[entry_id] = replacement_content
                elif isinstance(tool_call_id, str) and tool_call_id:
                    archived_by_tool_call_id[tool_call_id] = replacement_content
        return archived_by_entry_id, archived_by_tool_call_id, superseded_context_ids

    @staticmethod
    def _is_folding_compaction(entry: dict[str, Any]) -> bool:
        """Failed, cancelled and skipped attempts are metadata only.

        They must not become the folding boundary, otherwise the history
        before them would be dropped from the model context.
        """
        data = entry.get("data")
        status = data.get("status") if isinstance(data, dict) else None
        return status not in {"failed", "interrupted", "skipped"}

    @staticmethod
    def _escape_snapshot_xml_attr(value: str) -> str:
        return (
            value.replace("&", "&amp;")
            .replace("<", "&lt;")
            .replace(">", "&gt;")
            .replace('"', "&quot;")
            .replace("'", "&#x27;")
        )

    @classmethod
    def _format_baseline_snapshot(
        cls,
        source: dict[str, Any],
        display: Any,
        value: Any,
    ) -> Any:
        kind = str(source.get("kind") or "")
        key = str(source.get("key") or "")
        title_attr = ""
        if isinstance(display, dict):
            title = display.get("title")
            if isinstance(title, str) and title:
                title_attr = f' title="{cls._escape_snapshot_xml_attr(title)}"'
        open_tag = f'<context_snapshot key="{cls._escape_snapshot_xml_attr(f"{kind}/{key}")}"{title_attr}>'
        close_tag = "</context_snapshot>"
        if isinstance(value, list):
            return [
                {"type": "text", "text": open_tag},
                *value,
                {"type": "text", "text": close_tag},
            ]
        return f"{open_tag}\n{value}\n{close_tag}"

    @staticmethod
    def _context_identity_key(entry: dict[str, Any]) -> tuple[str, str, str]:
        source = entry.get("source")
        if isinstance(source, dict):
            kind = str(source.get("kind") or "")
            key = str(source.get("key") or "")
        else:
            kind, key = "", ""
        if not kind and not key:
            return "", "", f"\x00{entry.get('id') or ''}"
        return kind, key, f"{kind}\x00{key}"

    @staticmethod
    def _is_message_context_entry(entry: dict[str, Any]) -> bool:
        if entry.get("kind") != "context":
            return False
        source = entry.get("source")
        if not isinstance(source, dict):
            return False
        return source.get("scope") == "message" or source.get("kind") == "application-attachments"

    @classmethod
    def _apply_compaction_folding(
        cls,
        entries: list[dict[str, Any]],
    ) -> list[dict[str, Any]]:
        last_compaction_index = next(
            (
                index
                for index in range(len(entries) - 1, -1, -1)
                if entries[index].get("kind") == "compaction"
                and cls._is_folding_compaction(entries[index])
            ),
            -1,
        )
        if last_compaction_index < 0:
            return entries
        compaction_entry = entries[last_compaction_index]
        summary_range = cls._extract_summary_range(compaction_entry)
        if summary_range is None:
            return entries[last_compaction_index:]

        start_id, end_id = summary_range
        id_to_index = {
            entry_id: index
            for index, entry in enumerate(entries)
            if isinstance((entry_id := entry.get("id")), str)
        }
        start_index = id_to_index.get(start_id)
        end_index = id_to_index.get(end_id)
        if start_index is None or end_index is None or start_index > end_index:
            return entries[last_compaction_index:]

        compaction_id = compaction_entry.get("id")
        if not isinstance(compaction_id, str) or not compaction_id:
            c_data = compaction_entry.get("data")
            raw_cid = c_data.get("compaction_id") if isinstance(c_data, dict) else None
            compaction_id = f"compact-{raw_cid}" if isinstance(raw_cid, str) and raw_cid else "compact"

        suffix_identities: set[str] = set()
        for idx in range(end_index + 1, len(entries)):
            if idx == last_compaction_index:
                continue
            cand = entries[idx]
            if cand.get("kind") != "context" or cls._is_message_context_entry(cand):
                continue
            _, _, id_key = cls._context_identity_key(cand)
            suffix_identities.add(id_key)

        tracked: dict[str, dict[str, Any]] = {}
        order_seen: list[str] = []
        for idx in range(0, end_index + 1):
            cand = entries[idx]
            if cand.get("kind") != "context" or cls._is_message_context_entry(cand):
                continue
            if str(cand.get("loop_name") or "root") != "root":
                continue
            kind, key, id_key = cls._context_identity_key(cand)
            if kind == "application-text" and key == "pa:input-time":
                continue
            state = tracked.get(id_key)
            if state is None:
                state = {"kind": kind, "key": key, "in_range": False, "range_legacy": []}
                tracked[id_key] = state
                order_seen.append(id_key)
            state["latest"] = cand
            state["source"] = cand.get("source")
            state["data"] = cand.get("data")
            if start_index <= idx <= end_index:
                state["in_range"] = True
                state["range_legacy"].append(cand)

        modern: list[tuple[int, int, str, str, dict[str, Any], str, str]] = []
        legacy: list[dict[str, Any]] = []
        pending_rehydrated_rev: dict[str, str] = {}

        for id_key in order_seen:
            state = tracked[id_key]
            if not state["in_range"]:
                continue
            data = state["data"] if isinstance(state["data"], dict) else None
            source = state["source"] if isinstance(state["source"], dict) else None
            if data is not None and data.get("action") == "removed":
                continue
            if data is not None and data.get("full_content") is not None and source is not None:
                display = data.get("display")
                if display is None:
                    display = state["latest"].get("display")
                content = cls._format_baseline_snapshot(
                    source, display, data["full_content"]
                )
                copied_data = {
                    k: v for k, v in data.items() if k != "baseline_revision"
                }
                copied_data["action"] = "published"
                copied_data["reason"] = "compaction_baseline"
                copied_data["update_format"] = "snapshot"
                raw_order = data.get("order")
                has_order = 0 if isinstance(raw_order, int) and not isinstance(raw_order, bool) else 1
                order_val = raw_order if has_order == 0 else 2_147_483_647
                synthetic = {
                    "kind": "context",
                    "id": f"ctx:baseline:{compaction_id}:{state['kind']}/{state['key']}",
                    "parent_id": compaction_entry.get("id"),
                    "loop_name": "root",
                    "source": dict(source),
                    "message": {"role": "user", "content": content},
                    "data": copied_data,
                }
                rev = data.get("revision") if isinstance(data.get("revision"), str) else ""
                modern.append(
                    (has_order, order_val, state["kind"], state["key"], synthetic, id_key, rev)
                )
                continue
            if id_key not in suffix_identities:
                legacy.extend(state["range_legacy"])

        modern.sort(key=lambda item: (item[0], item[1], item[2], item[3]))
        baselines: list[dict[str, Any]] = []
        for _, _, _, _, entry_obj, id_key, rev in modern:
            baselines.append(entry_obj)
            if rev:
                pending_rehydrated_rev[id_key] = rev
        baselines.extend(legacy)

        result: list[dict[str, Any]] = []
        for index, entry in enumerate(entries):
            if index == start_index:
                result.append(compaction_entry)
                result.extend(baselines)
            if index == last_compaction_index:
                continue
            if start_index <= index <= end_index:
                continue
            if (
                index > end_index
                and entry.get("kind") == "context"
                and not cls._is_message_context_entry(entry)
                and pending_rehydrated_rev
            ):
                _, _, id_key = cls._context_identity_key(entry)
                base_rev = pending_rehydrated_rev.pop(id_key, None)
                entry_data = entry.get("data")
                if (
                    base_rev is not None
                    and isinstance(entry_data, dict)
                    and entry_data.get("reason") == "rehydrated"
                    and entry_data.get("revision") == base_rev
                ):
                    continue
            result.append(entry)
        return result

    @staticmethod
    def _extract_summary_range(entry: dict[str, Any]) -> tuple[str, str] | None:
        data = entry.get("data")
        if not isinstance(data, dict):
            return None
        summary_range = data.get("summary_range")
        if not isinstance(summary_range, dict):
            return None
        start_entry_id = summary_range.get("start_entry_id")
        end_entry_id = summary_range.get("end_entry_id")
        if not isinstance(start_entry_id, str) or not isinstance(end_entry_id, str):
            return None
        return start_entry_id, end_entry_id

    @classmethod
    def _entries_to_messages(
        cls,
        entries: list[dict[str, Any]],
        *,
        include_non_root_synthetic: bool = False,
        deprecated_ids: frozenset[str] = frozenset(),
    ) -> list[dict[str, Any]]:
        """Convert history entries into LLM-visible messages.

        Two jobs layered together:
        1. message entries → copied dict; if the entry id is in
           ``deprecated_ids`` (what-if rerun marker), prefix the content with
           ``DEPRECATED_PREFIX`` so the LLM treats the stale turn as context
           rather than authoritative conclusion.
        2. ``ask_user_answer`` / ``tool_result`` entries → synthetic
           tool-role message tied to the original ``tool_call_id`` (upstream
           from main: needed to realize user answers + tool outputs into the
           LLM turn). Deprecation prefix does not apply here — tool results
           are the concrete facts, not the "old conclusions" we want the LLM
           to ignore. ``child_pause`` is intentionally excluded from
           ``LLM_CONTEXT_KINDS`` and never reaches the model.
        """
        legacy_times = _collect_legacy_input_times(entries)
        latest: dict[tuple[str, str, str], int] = {}
        replacement_keys: dict[int, tuple[str, str, str]] = {}
        for index, entry in enumerate(entries):
            source = entry.get("source") or {}
            if not isinstance(source, dict):
                continue
            data = source.get("data") or {}
            if not isinstance(data, dict):
                continue
            if entry.get("kind") == "context" and data.get("replace_previous") is True:
                key = (str(entry.get("loop_name") or "root"), str(source.get("kind")), str(source.get("key")))
                replacement_keys[index] = key
                latest[key] = index
        result: list[dict[str, Any]] = []
        for index, entry in enumerate(entries):
            key = replacement_keys.get(index)
            if key is not None and latest[key] != index:
                continue
            message = entry.get("message")
            if isinstance(message, dict):
                copied = dict(message)
                copied.pop("_display_content", None)
                copied.pop("topic_asset_refs", None)
                copied.pop("refs", None)
                copied.pop("context_attachments", None)
                copied.pop("_evidence", None)
                runtime_content = copied.pop("_runtime_content", None)
                if runtime_content is not None:
                    copied["content"] = runtime_content
                if (
                    copied.get("role") == "assistant"
                    and copied.get("_error")
                    and not cls._extract_text(copied.get("content")).strip()
                ):
                    continue
                if entry.get("kind") == "context":
                    copied["_context"] = True
                entry_id = entry.get("id")
                if isinstance(entry_id, str):
                    copied["_entry_id"] = entry_id
                    if entry_id in deprecated_ids:
                        copied["content"] = cls._prefix_deprecated(
                            copied.get("content")
                        )
                role = copied.get("role")
                if role == "user":
                    header = cls._user_message_header(entry, message, legacy_times)
                    if header:
                        copied["content"] = _prepend_header_to_content(
                            copied.get("content"), header
                        )
                    cls._annotate_image_part_indices(copied)
                elif role == "tool":
                    stamp = cls._answer_or_tool_timestamp(entry, legacy_times)
                    if stamp:
                        copied["content"] = _prepend_header_to_content(
                            copied.get("content"), stamp
                        )
                    cls._annotate_image_part_indices(copied)
                result.append(copied)
                continue

            kind = str(entry.get("kind") or "message")
            if kind not in {"ask_user_answer", "tool_result"}:
                continue
            if not include_non_root_synthetic and str(entry.get("loop_name") or "root") != "root":
                continue
            payload = entry.get("data")
            if not isinstance(payload, dict):
                continue
            tool_call_id = payload.get("tool_call_id")
            if not isinstance(tool_call_id, str) or not tool_call_id:
                continue
            content = cls._tool_result_content(kind, payload)
            stamp = cls._answer_or_tool_timestamp(entry, legacy_times)
            if stamp:
                content = _prepend_header_to_content(content, stamp)
            cls._apply_synthetic_tool_result(
                result,
                tool_call_id=tool_call_id,
                content=content,
                entry_id=(
                    str(entry["id"])
                    if isinstance(entry.get("id"), str)
                    else None
                ),
            )
        return result

    @classmethod
    def _answer_or_tool_timestamp(
        cls,
        entry: dict[str, Any],
        legacy_times: dict[str, tuple[str, str]],
    ) -> str:
        kind = str(entry.get("kind") or "message")
        received_at = entry.get("received_at") if isinstance(entry.get("received_at"), str) else ""
        if kind == "ask_user_answer" or received_at:
            tz_name = entry.get("time_zone") if isinstance(entry.get("time_zone"), str) else ""
            if not received_at and legacy_times:
                for key in ("client_request_id", "command_id"):
                    req_id = entry.get(key)
                    if isinstance(req_id, str) and req_id in legacy_times:
                        received_at, tz_name = legacy_times[req_id]
                        break
            if received_at:
                return _format_frozen_timestamp(received_at, tz_name)
        return _format_frozen_timestamp(entry.get("timestamp"))

    @classmethod
    def _user_message_header(
        cls,
        entry: dict[str, Any],
        raw_message: dict[str, Any],
        legacy_times: dict[str, tuple[str, str]],
    ) -> str:
        if str(entry.get("kind") or "message") != "message":
            return ""
        if raw_message.get("_start_reason") == "background-completion":
            return ""
        raw_text = cls._extract_text(raw_message.get("content", "")).strip()
        if raw_text.startswith(_SYNTHETIC_SYSTEM_USER_PREFIXES):
            return ""
        received_at = entry.get("received_at") if isinstance(entry.get("received_at"), str) else ""
        tz_name = entry.get("time_zone") if isinstance(entry.get("time_zone"), str) else ""
        if not received_at:
            from_attachment = _extract_attachment_input_time(raw_message.get("context_attachments"))
            if from_attachment is not None:
                received_at, tz_name = from_attachment
        if not received_at and legacy_times:
            for key in ("client_request_id", "command_id"):
                req_id = entry.get(key)
                if isinstance(req_id, str) and req_id in legacy_times:
                    received_at, tz_name = legacy_times[req_id]
                    break
        if not received_at:
            ts = entry.get("timestamp")
            received_at = ts if isinstance(ts, str) else ""
            tz_name = ""
        stamp = _format_frozen_timestamp(received_at, tz_name)
        input_kind = entry.get("input_kind") if isinstance(entry.get("input_kind"), str) else ""
        if not input_kind and raw_message.get("_start_reason") == "pack-event":
            input_kind = "external_event"
        label = ""
        if input_kind == "external_event":
            label = "[外部事件触发]"
        elif input_kind == "system":
            label = "[系统触发]"
        if stamp and label:
            return f"{stamp} {label}"
        return stamp or label

    @staticmethod
    def _repair_openai_tool_sequences(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
        """Keep OpenAI tool rows paired with their immediately preceding assistant calls."""

        out: list[dict[str, Any]] = []
        index = 0
        while index < len(messages):
            message = messages[index]
            if message.get("role") == "assistant" and message.get("tool_calls"):
                out.append(message)
                index += 1
                raw_calls = message.get("tool_calls")
                expected_ids = [
                    str(tc.get("id", ""))
                    for tc in (raw_calls if isinstance(raw_calls, list) else [])
                    if isinstance(tc, dict) and tc.get("id")
                ]
                satisfied: set[str] = set()
                while index < len(messages) and messages[index].get("role") == "tool":
                    current = messages[index]
                    tid = str(current.get("tool_call_id") or "")
                    if tid and tid in expected_ids:
                        out.append(current)
                        satisfied.add(tid)
                    index += 1
                for tid in expected_ids:
                    if tid and tid not in satisfied:
                        out.append(
                            {
                                "role": "tool",
                                "tool_call_id": tid,
                                "content": _SYNTHETIC_INTERRUPT_TOOL_CONTENT,
                            }
                        )
                continue
            if message.get("role") == "tool":
                index += 1
                continue
            out.append(message)
            index += 1
        return out

    @staticmethod
    def _prefix_deprecated(content: Any) -> Any:
        if isinstance(content, str):
            return DEPRECATED_PREFIX + content
        if isinstance(content, list):
            prefixed = False
            new_content: list[Any] = []
            for part in content:
                if (
                    not prefixed
                    and isinstance(part, dict)
                    and part.get("type") == "text"
                    and isinstance(part.get("text"), str)
                ):
                    new_part = dict(part)
                    new_part["text"] = DEPRECATED_PREFIX + part["text"]
                    new_content.append(new_part)
                    prefixed = True
                    continue
                new_content.append(part)
            if not prefixed:
                new_content.insert(0, {"type": "text", "text": DEPRECATED_PREFIX.strip()})
            return new_content
        return DEPRECATED_PREFIX + str(content)

    @staticmethod
    def _tool_result_content(kind: str, payload: dict[str, Any]) -> str | list:
        if kind == "tool_result":
            content = payload.get("content")
            if isinstance(content, list):
                return content
            return str(content or "")
        answer = payload.get("answer")
        if isinstance(answer, str) and answer.strip():
            return answer
        return json.dumps(
            {
                key: value
                for key, value in payload.items()
                if key != "tool_call_id"
            },
            ensure_ascii=False,
        )

    @classmethod
    def _apply_synthetic_tool_result(
        cls,
        messages: list[dict[str, Any]],
        *,
        tool_call_id: str,
        content: str | list,
        entry_id: str | None = None,
    ) -> None:
        for index in range(len(messages) - 1, -1, -1):
            message = messages[index]
            if message.get("role") != "tool":
                continue
            if str(message.get("tool_call_id") or "") != tool_call_id:
                continue
            updated = dict(message)
            updated["content"] = content
            if entry_id is not None:
                updated["_entry_id"] = entry_id
            cls._annotate_image_part_indices(updated)
            messages[index] = updated
            return
        message = {
            "role": "tool",
            "tool_call_id": tool_call_id,
            "content": content,
        }
        if entry_id is not None:
            message["_entry_id"] = entry_id
        cls._annotate_image_part_indices(message)
        messages.append(message)

    @staticmethod
    def _annotate_image_part_indices(message: dict[str, Any]) -> None:
        content = message.get("content")
        if not isinstance(content, list):
            message.pop(IMAGE_PART_INDICES_FIELD, None)
            return
        indices = [
            index
            for index, part in enumerate(content)
            if isinstance(part, dict) and part.get("type") in _IMAGE_PART_TYPES
        ]
        if indices:
            message[IMAGE_PART_INDICES_FIELD] = indices
        else:
            message.pop(IMAGE_PART_INDICES_FIELD, None)

    def has_marker(self, marker: str, *, branch_tip: str | None = None) -> bool:
        return self.scan_markers([marker], branch_tip=branch_tip).get(marker, False)

    def scan_markers(
        self,
        markers: list[str],
        *,
        branch_tip: str | None = None,
    ) -> dict[str, bool]:
        found = {marker: False for marker in markers}
        if not markers:
            return found
        for entry in self._store.entries(branch_tip=branch_tip):
            message = entry.get("message")
            if not isinstance(message, dict):
                continue
            text = self._extract_text(message.get("content", ""))
            if not text:
                continue
            for marker in markers:
                if not found[marker] and marker in text:
                    found[marker] = True
        return found

    @staticmethod
    def _extract_text(content: Any) -> str:
        if isinstance(content, str):
            return content
        if isinstance(content, list):
            return "".join(
                str(part.get("text", ""))
                for part in content
                if isinstance(part, dict) and part.get("type") == "text"
            )
        return str(content)
