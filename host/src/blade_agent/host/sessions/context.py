"""History-derived helpers for prompt/context construction."""

from __future__ import annotations

import json
from typing import Any

from blade_agent.core.protocols.history import HistoryStore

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

# Prefix injected into content of deprecated entries (R5.9). Kept as a Chinese
# tag so the LLM gets an unambiguous cue that these messages should be ignored
# and a full rerun is required.
DEPRECATED_PREFIX = "[已作废 · whatif 重跑] "

# Same JSON shape as core.runtime.loop._error_result(loop._TOOL_INTERRUPT_USER_MESSAGE).
_SYNTHETIC_INTERRUPT_TOOL_CONTENT = json.dumps(
    {"error": "执行已被中止（用户选择了停止）。"},
    ensure_ascii=False,
)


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
        return self._store.entries(branch_tip=branch_tip)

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
            # Legacy signature without branch_tip — call without kwarg.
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
        entries = self._store.entries(branch_tip=branch_tip)
        if not entries:
            return []

        intermediate = self._apply_planning_folding(entries)
        archived = self._apply_tool_result_archives(intermediate)
        folded = self._apply_compaction_folding(archived)
        # 注意：root 过滤必须放在所有 folding 之后。compaction.summary_range 的
        # start/end 端点可能指向 child loop 的 entry，先按 loop_name 过滤会让
        # _apply_compaction_folding 找不到端点 → 回退成 entries[last_compaction_index:]
        # → 砍掉 compaction 之前的 root 消息。先 fold 后过滤，端点查找用的是完整
        # entries，过滤只影响最终 LLM 看到的内容。
        return self._root_context_entries(folded)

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
    def _apply_tool_result_archives(entries: list[dict[str, Any]]) -> list[dict[str, Any]]:
        archived_by_entry_id, archived_by_tool_call_id = (
            ContextBuilder._collect_archived_tool_results(entries)
        )
        if not archived_by_entry_id and not archived_by_tool_call_id:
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
            message = entry.get("message")
            if isinstance(message, dict) and message.get("role") == "tool":
                entry_id = entry.get("id")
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
                    entry_id = entry.get("id")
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
    ) -> tuple[dict[str, str], dict[str, str]]:
        archived_by_entry_id: dict[str, str] = {}
        archived_by_tool_call_id: dict[str, str] = {}
        for entry in entries:
            if str(entry.get("kind") or "message") not in {TOOL_RESULT_ARCHIVE_KIND, "compaction"}:
                continue
            data = entry.get("data")
            if not isinstance(data, dict):
                continue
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
        return archived_by_entry_id, archived_by_tool_call_id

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
    def _apply_compaction_folding(
        entries: list[dict[str, Any]],
    ) -> list[dict[str, Any]]:
        last_compaction_index = next(
            (
                index
                for index in range(len(entries) - 1, -1, -1)
                if entries[index].get("kind") == "compaction"
                and ContextBuilder._is_folding_compaction(entries[index])
            ),
            -1,
        )
        if last_compaction_index < 0:
            return entries
        summary_range = ContextBuilder._extract_summary_range(entries[last_compaction_index])
        if summary_range is None:
            return entries[last_compaction_index:]

        start_id, end_id = summary_range
        preserve_context_entries = (
            isinstance(entries[last_compaction_index].get("data"), dict)
            and entries[last_compaction_index]["data"].get("trigger") == "forced_retry"
        )
        id_to_index = {
            entry_id: index
            for index, entry in enumerate(entries)
            if isinstance((entry_id := entry.get("id")), str)
        }
        start_index = id_to_index.get(start_id)
        end_index = id_to_index.get(end_id)
        if start_index is None or end_index is None or start_index > end_index:
            return entries[last_compaction_index:]

        result: list[dict[str, Any]] = []
        for index, entry in enumerate(entries):
            if index == start_index:
                result.append(entries[last_compaction_index])
            if index == last_compaction_index:
                continue
            if start_index <= index <= end_index:
                # A forced retry happens after the current direct user entry
                # is already durable. Keep Context snapshots inside that
                # folded range in place so the retry branch remains
                # Context -> direct user without appending a duplicate user.
                source = entry.get("source")
                is_diff_context = (
                    entry.get("kind") == "context"
                    and isinstance(source, dict)
                    and source.get("form") == "diff"
                )
                is_message_context = isinstance(source, dict) and (
                    source.get("scope") == "message" or source.get("kind") == "application-attachments"
                )
                if (
                    preserve_context_entries and not is_message_context or is_diff_context
                ) and entry.get("kind") == "context":
                    result.append(entry)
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
                # No text part existed — prepend a synthetic one so the LLM
                # still sees the marker even for multi-modal entries.
                new_content.insert(0, {"type": "text", "text": DEPRECATED_PREFIX.strip()})
            return new_content
        return DEPRECATED_PREFIX + str(content)

    @staticmethod
    def _tool_result_content(kind: str, payload: dict[str, Any]) -> str | list:
        if kind == "tool_result":
            content = payload.get("content")
            if isinstance(content, list):
                return content  # 保留多模态结构（text + image_url）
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
