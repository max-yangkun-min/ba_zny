"""Branch-aware JSONL history store."""

from __future__ import annotations

from blade_agent.host.runner_reads import runner_read

from xxhash import xxh3_128
import json
import logging
import os
import re
import shutil
import tempfile
import threading
from collections.abc import Sequence
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from uuid import uuid4

from .history_writes import HistoryWrite, HistoryWriteRejected

from blade_agent.core.protocols.history import CheckpointGranularity, HistoryStore
from blade_agent.core.runtime.types import Entry

logger = logging.getLogger(__name__)

TOOL_RESULT_THRESHOLD = 10 * 1024
FILE_REF_PREFIX = "__FILE__:"
EXTERNALIZED_MESSAGE_KINDS = frozenset(
    {"message", "context", "planning_summary", "compaction"}
)
DETACHED_ANNOTATION_KINDS = frozenset(
    {"post_chat_followup", "turn_timing", "run_timing", "turn_error", "console_selection", "history_write_result", "model_image_filter", "run_preparation"}
)
_SYSTEM_REMINDER_RE = re.compile(
    r"^\s*<system-reminder>\s*[\s\S]*?\s*</system-reminder>\s*$",
    re.IGNORECASE,
)
_path_locks: dict[str, threading.Lock] = {}
_path_locks_guard = threading.Lock()


@contextmanager
def _get_path_lock(path: Path):
    path_key = str(path.resolve())
    with _path_locks_guard:
        lock = _path_locks.get(path_key)
        if lock is None:
            lock = threading.Lock()
            _path_locks[path_key] = lock
        from .image_migration import history_process_lock
    with lock, history_process_lock(path):
        yield


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def history_stat_signature(path: Path) -> str:
    try:
        stat = path.stat()
    except FileNotFoundError:
        return "missing"
    return f"{stat.st_size}:{stat.st_mtime_ns}"


def history_content_digest(path: Path) -> str:
    """文件内容的短摘要，用于确认缓存确实还对应同一份内容。

    只用 size+mtime 不足以判断"没变"：同尺寸的原地改写如果落在同一时间戳粒度
    内，签名完全相同，缓存就会继续返回陈旧快照（CI 上已实测复现）。摘要只作缓存
    失效判据、不用于安全用途。一次顺序读取远比它避免的 JSON 解析便宜；
    增量加载复用同一种 XXH3-128 全前缀校验。这是非安全缓存身份，不用于鉴权或签名。
    """
    digest = xxh3_128()
    try:
        with path.open("rb") as handle:
            for chunk in iter(lambda: handle.read(1 << 20), b""):
                digest.update(chunk)
    except FileNotFoundError:
        return "missing"
    return digest.hexdigest()


def read_session_header(path: Path) -> dict[str, Any] | None:
    """Read config without retaining history or waiting for the history writer.

    Keep one open file across replacements and bound reads to its initial size,
    so concurrent appends cannot extend a header-less scan indefinitely.
    """
    try:
        with path.open("rb") as handle:
            remaining = os.fstat(handle.fileno()).st_size
            while remaining:
                line = handle.readline(remaining)
                if not line:
                    break
                remaining -= len(line)
                try:
                    text = line.decode("utf-8")
                except UnicodeDecodeError as exc:
                    if remaining == 0 and exc.reason == "unexpected end of data":
                        break  # A writer has not finished its final UTF-8 character.
                    raise
                if not text.strip():
                    continue
                try:
                    raw = json.loads(text)
                except json.JSONDecodeError:
                    continue
                if isinstance(raw, dict) and raw.get("kind") == "session_header":
                    return raw
    except FileNotFoundError:
        pass
    return None


def _generate_id(existing: set[str]) -> str:
    while True:
        eid = os.urandom(4).hex()
        if eid not in existing:
            return eid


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


def _is_system_reminder(content: Any) -> bool:
    return bool(_SYSTEM_REMINDER_RE.match(_extract_text(content)))


class JsonlHistoryStore(HistoryStore):
    """Append-only history store with explicit branch tips."""

    def __init__(
        self,
        session_root: Path,
        *,
        history_dir: Path | None = None,
        session_id: str | None = None,
        history_writer: HistoryWrite | None = None,
        local_writes: bool = False,
        base_store: JsonlHistoryStore | None = None,
    ) -> None:
        self._session_root = Path(session_root).resolve()
        self._session_id = session_id or self._session_root.name
        self._history_writer = history_writer
        self._local_writes = local_writes
        self._history_dir = (
            Path(history_dir).resolve()
            if history_dir is not None
            else self._session_root / ".blade" / "history"
        )
        self._subagents_dir = self._history_dir / "subagents"
        self._tool_results_dir = self._history_dir / "tool-results"
        self._session_file = self._history_dir / "session.jsonl"
        self._raw_entries: list[dict[str, Any]] = []
        self._annotations: list[dict[str, Any]] = []
        self._by_id: dict[str, dict[str, Any]] = {}
        self._ordered_ids: list[str] = []
        self._active_branch: str | None = None
        self._deprecated_ids: set[str] = set()
        self._dir_ensured = False
        self._source_signature = "missing"
        self.load(base_store=base_store)

    @property
    def session_dir(self) -> Path:
        return self._session_root

    @property
    def history_dir(self) -> Path:
        return self._history_dir

    @property
    def source_signature(self) -> str:
        return self._source_signature

    @property
    def branches(self) -> list[str]:
        children: set[str] = set()
        for entry in self._by_id.values():
            parent_id = entry.get("parent_id")
            if isinstance(parent_id, str) and parent_id:
                children.add(parent_id)
        tips = [entry_id for entry_id in self._ordered_ids if entry_id not in children]
        if self._active_branch and self._active_branch not in tips:
            tips.append(self._active_branch)
        return tips

    @property
    def active_branch(self) -> str | None:
        return self._active_branch

    def session_header(self) -> dict[str, Any] | None:
        for raw in self._raw_entries:
            if raw.get("kind") == "session_header":
                return dict(raw)
        return None

    def create_header(
        self,
        *,
        session_id: str,
        model: str | None = None,
        intent: str | None = None,
        enable_thinking: bool | None = None,
        extra: dict[str, Any] | None = None,
    ) -> None:
        payload = {
            "kind": "session_header",
            "id": session_id,
            "timestamp": _now_iso(),
            "model": model,
            "intent": intent,
        }
        if enable_thinking is not None:
            payload["enable_thinking"] = enable_thinking
        if extra:
            payload.update(extra)
        self.append(payload)

    def load(self, *, base_store: JsonlHistoryStore | None = None) -> bool:
        try:
            with self._session_file.open("rb") as handle:
                stat = os.fstat(handle.fileno())
                source_signature = f"{stat.st_size}:{stat.st_mtime_ns}"
                history_bytes = handle.read()
        except FileNotFoundError:
            history_bytes = b""
            source_signature = "missing"
            exists = False
        else:
            exists = True
        digest = xxh3_128()
        offset = 0
        if base_store is not None and base_store._appendable and len(history_bytes) >= base_store._loaded_offset:
            digest.update(memoryview(history_bytes)[:base_store._loaded_offset])
            reuse = digest.hexdigest() == base_store.content_digest
        else:
            reuse = False
        if reuse:
            offset = base_store._loaded_offset
            self._raw_entries = list(base_store._raw_entries)
            self._annotations = list(base_store._annotations)
            self._by_id = dict(base_store._by_id)
            self._ordered_ids = list(base_store._ordered_ids)
            self._active_branch = base_store._active_branch
            self._deprecated_ids = set(base_store._deprecated_ids)
        else:
            self._raw_entries = []
            self._annotations = []
            self._by_id = {}
            self._ordered_ids = []
            self._active_branch = None
            self._deprecated_ids = set()
        if not reuse:
            digest = xxh3_128()
        digest.update(memoryview(history_bytes)[offset:])
        self.content_digest = digest.hexdigest() if exists else "missing"
        tail = history_bytes[offset:]
        try:
            history_text = tail.decode("utf-8")
        except UnicodeDecodeError as exc:
            if exc.reason != "unexpected end of data":
                raise
            history_text = tail[:tail.rfind(b"\n") + 1].decode("utf-8")
        # A complete final record without LF may be extended or repaired by the
        # writer. Only reuse snapshots ending at an actual JSONL boundary.
        self._loaded_offset = len(history_bytes)
        self._appendable = not history_bytes or history_bytes.endswith(b"\n")
        # JSONL uses LF record boundaries. Unicode separators (such as U+0085)
        # are valid JSON string content, not additional history records.
        for line_number, line in enumerate(
            history_text.split("\n"),
            start=1,
        ):
            line = line.strip()
            if not line:
                continue
            try:
                raw = json.loads(line)
            except json.JSONDecodeError as exc:
                logger.warning(
                    "skipping corrupted history entry in %s at line %s: %s",
                    self._session_file,
                    line_number,
                    exc,
                )
                continue
            self._raw_entries.append(raw)
            self._apply_loaded_entry(raw)
        self._dir_ensured = exists
        self._source_signature = source_signature
        return exists

    def has_import_boundary(self) -> bool:
        return any(
            entry.get("kind") == "truncate" and entry.get("import_boundary") is True
            for entry in reversed(self._raw_entries)
        )

    def raw_entries(self) -> tuple[dict[str, Any], ...]:
        """Raw records including idless run controls; callers must not mutate them."""
        return tuple(self._raw_entries)

    def append(self, entry: Entry, *, branch_tip: str | None = None) -> str:
        self._require_writer()
        if self._history_writer is None:
            from .image_assets import ImageAssetStore
            entry = ImageAssetStore(self._session_root, self._history_dir).externalize(entry)
        raw = self._normalize_entry(dict(entry), branch_tip=branch_tip)
        self._persist_raw(raw)
        self._raw_entries.append(raw)
        self._apply_loaded_entry(raw)
        return str(raw.get("id", ""))

    def append_annotation(self, entry: Entry) -> str:
        """Persist metadata without adding a node to the conversation tree."""
        raw = dict(entry)
        existing_ids = set(self._by_id)
        existing_ids.update(
            str(item["id"])
            for item in self._annotations
            if isinstance(item.get("id"), str)
        )
        raw["id"] = _generate_id(existing_ids)
        raw.setdefault("timestamp", _now_iso())
        raw.setdefault("loop_name", "root")
        raw.pop("parent_id", None)
        self._persist_raw(raw)
        self._raw_entries.append(raw)
        self._annotations.append(raw)
        return str(raw["id"])

    @runner_read
    def branch_records(self, *, branch_tip: str | None = None) -> list[dict[str, Any]]:
        """Read-only branch records without materializing or copying message bodies."""
        chain: list[dict[str, Any]] = []
        visited: set[str] = set()
        current = branch_tip if branch_tip is not None else self._active_branch
        while current and current not in visited:
            visited.add(current)
            entry = self._by_id.get(current)
            if entry is None:
                break
            chain.append(entry)
            parent_id = entry.get("parent_id")
            current = parent_id if isinstance(parent_id, str) else None
        chain.reverse()
        return chain

    def entries(
        self,
        *,
        branch_tip: str | None = None,
        materialize_external: bool = True,
    ) -> list[Entry]:
        return [self._materialize_entry(entry, materialize_external=materialize_external)
                for entry in self.branch_records(branch_tip=branch_tip)]

    def annotations(self) -> list[Entry]:
        return [dict(entry) for entry in self._annotations]

    def all_entries(self, *, materialize_external: bool = True) -> list[Entry]:
        """全部节点（含子循环），按落盘顺序。

        ``materialize_external=False`` 时只回 `__FILE__:` 引用、不读工具结果文件：
        只要元数据的调用方（消息导航目录）不该为成千上万条工具结果付 IO。
        """
        entries = [
            self._materialize_entry(
                self._by_id[entry_id], materialize_external=materialize_external
            )
            for entry_id in self._ordered_ids
        ]
        return entries + [dict(entry) for entry in self._annotations]

    def list_history(self) -> dict[str, Any]:
        """Return all nodes with token usage and diff for history visualization."""
        nodes: list[dict[str, Any]] = []

        prev_total: int = 0
        for entry_id in self._ordered_ids:
            raw = self._by_id[entry_id]
            kind = raw.get("kind", "")
            if kind in ("session_header", "rewind_marker"):
                continue
            entry = self._materialize_entry(raw)
            message = entry.get("message", {})
            role = message.get("role", "")
            usage = message.get("_usage", {}) if isinstance(message, dict) else {}
            total = usage.get("total_tokens", 0) if isinstance(usage, dict) else 0
            token_diff = total - prev_total if total > 0 and prev_total > 0 else total
            if total > 0:
                prev_total = total

            preview = ""
            content: Any = message.get("content", "") if isinstance(message, dict) else ""
            if kind == "message":
                if role == "assistant" and message.get("tool_calls"):
                    names = [
                        str(tc.get("function", {}).get("name", ""))
                        for tc in message["tool_calls"]
                    ]
                    preview = ", ".join(n for n in names if n)
                else:
                    preview = _extract_text(message.get("content", ""))[:120]
            elif kind == "ask_user_answer":
                data = raw.get("data") if isinstance(raw.get("data"), dict) else {}
                answer = str(data.get("answer", "")) if isinstance(data, dict) else ""
                content = answer
                preview = answer[:120] if answer else str(kind)
            else:
                preview = str(kind)

            nodes.append({
                "id": entry_id,
                "parent_id": raw.get("parent_id"),
                "kind": kind,
                "role": role,
                "timestamp": raw.get("timestamp"),
                "preview": preview,
                "content": content,
                "tool_calls": message.get("tool_calls") if role == "assistant" else None,
                "usage": usage if usage else None,
                "total_tokens": total,
                "token_diff": token_diff,
                "is_deprecated": entry_id in self._deprecated_ids,
                "loop_name": raw.get("loop_name", "root"),
            })

        return {
            "nodes": nodes,
            "active_branch": self._active_branch,
            "branches": self.branches,
        }

    def list_checkpoints(
        self,
        *,
        granularity: CheckpointGranularity = CheckpointGranularity.USER_MESSAGE,
        branch_tip: str | None = None,
    ) -> list[dict[str, Any]]:
        if branch_tip is None:
            entries = [
                self._materialize_entry(self._by_id[entry_id])
                for entry_id in self._ordered_ids
            ]
        else:
            entries = self.entries(branch_tip=branch_tip)
        checkpoint_entries = [
            entry for entry in entries if self._is_checkpoint(entry, granularity)
        ]
        checkpoint_ids = {
            str(entry["id"])
            for entry in checkpoint_entries
            if isinstance(entry.get("id"), str)
        }
        result: list[dict[str, Any]] = []
        for entry in checkpoint_entries:
            message = entry.get("message", {})
            result.append(
                {
                    "id": entry.get("id"),
                    "parent_id": self._nearest_checkpoint_ancestor(
                        entry.get("parent_id"),
                        checkpoint_ids,
                    ),
                    "timestamp": entry.get("timestamp"),
                    "kind": entry.get("kind"),
                    "role": message.get("role"),
                    "preview": self._checkpoint_preview(entry),
                    "content": _extract_text(message.get("content", "")),
                }
            )
        return result

    def resolve_checkout_target(self, checkpoint_id: str, position: str) -> str | None:
        """Compute the branch tip a checkout would land on, without mutating.

        ``before`` -> the checkpoint's parent (state before that message);
        ``turn_end`` -> the last entry of that checkpoint's turn. Pure: lets
        callers (e.g. files-only restore) resolve the target without writing a
        rewind_marker or moving ``active_branch``.
        """
        entry = self._by_id.get(checkpoint_id)
        if entry is None:
            raise ValueError(f"Entry '{checkpoint_id}' not found")
        if position == "before":
            target = entry.get("parent_id")
        elif position == "turn_end":
            target = self._turn_end_target(checkpoint_id)
        else:
            raise ValueError(f"Invalid position: {position}")
        if target is not None and not isinstance(target, str):
            raise ValueError(f"Invalid target_id for checkpoint '{checkpoint_id}'")
        return target

    def has_children(self, entry_id: str | None) -> bool:
        """Whether any entry is parented on ``entry_id`` (i.e. it has forward
        history). ``None`` checks for root-level entries. Used to decide whether
        a tip is a true leaf safe to overwrite-snapshot, vs a historical branch
        point whose manifest must stay immutable.
        """
        for entry in self._by_id.values():
            parent = entry.get("parent_id")
            if entry_id is None:
                if not isinstance(parent, str) or not parent:
                    return True
            elif parent == entry_id:
                return True
        return False

    def ancestor_chain_ids(self, entry_id: str | None) -> list[str]:
        """Walk parent_id links from ``entry_id`` to the root.

        Returns ``[entry_id, parent, ..., root]`` (``[]`` for ``None``). Used to
        find the nearest checkpoint that has a file snapshot when restoring.
        """
        chain: list[str] = []
        visited: set[str] = set()
        current = entry_id
        while isinstance(current, str) and current and current not in visited:
            visited.add(current)
            chain.append(current)
            entry = self._by_id.get(current)
            if entry is None:
                break
            parent_id = entry.get("parent_id")
            current = parent_id if isinstance(parent_id, str) else None
        return chain

    def checkout(self, checkpoint_id: str, position: str) -> dict[str, Any]:
        entry = self._by_id.get(checkpoint_id)
        if entry is None:
            raise ValueError(f"Entry '{checkpoint_id}' not found")
        materialized_entry = self._materialize_entry(entry)
        target = self.resolve_checkout_target(checkpoint_id, position)
        marker = {
            "kind": "rewind_marker",
            "timestamp": _now_iso(),
            "target_id": target,
        }
        self._persist_raw(marker)
        self._active_branch = target
        self._raw_entries.append(marker)
        return {
            "id": checkpoint_id,
            "content": _extract_text(
                materialized_entry.get("message", {}).get("content", "")
            )
            if position == "before"
            else "",
            "position": position,
            "branch_tip": target,
        }

    def truncate_to(self, target: str | None) -> list[str]:
        """Make history linear from root to ``target``; permanently drop every
        entry that is not an ancestor-or-equal of ``target``.

        This is the destructive alternative to ``checkout`` for callers that
        want a single linear timeline with no branches (the skill editor's
        rewind). Returns the dropped entry ids so the caller can prune their
        file snapshots. The session header and detached annotations are kept;
        rewind markers are dropped. ``active_branch`` is set to ``target``.
        """
        self.load()
        keep = set(self.ancestor_chain_ids(target))
        removed_ids: list[str] = []
        new_raw: list[dict[str, Any]] = []
        for raw in self._raw_entries:
            kind = raw.get("kind")
            if kind == "session_header":
                new_raw.append(raw)
                continue
            if kind in DETACHED_ANNOTATION_KINDS:
                new_raw.append(raw)
                continue
            if kind == "rewind_marker":
                continue
            entry_id = raw.get("id")
            if isinstance(entry_id, str) and entry_id in keep:
                new_raw.append(raw)
            elif isinstance(entry_id, str):
                removed_ids.append(entry_id)
        if self._history_writer is not None:
            self._write_operation("write", {
                "command_id": uuid4().hex,
                "kind": "Truncate",
                "write": {"target_id": target or "", "branch_tip": self._active_branch or ""},
            })
        else:
            self._rewrite_session_file(new_raw)
        self.load()
        self._active_branch = target
        return removed_ids

    def _rewrite_session_file(self, raws: list[dict[str, Any]]) -> None:
        self._require_writer()
        if self._history_writer is not None:
            raise RuntimeError("History replacement must use import_history")
        with _get_path_lock(self._session_file):
            self._session_file.parent.mkdir(parents=True, exist_ok=True)
            self._dir_ensured = True
            payload = "".join(json.dumps(raw, ensure_ascii=False) + "\n" for raw in raws)
            tmp_path: Path | None = None
            try:
                with tempfile.NamedTemporaryFile(
                    mode="w",
                    encoding="utf-8",
                    dir=self._session_file.parent,
                    prefix=f".{self._session_file.name}.",
                    suffix=".tmp",
                    delete=False,
                ) as tmp:
                    tmp_path = Path(tmp.name)
                    tmp.write(payload)
                    tmp.flush()
                    os.fsync(tmp.fileno())
                os.replace(tmp_path, self._session_file)
            except Exception:
                if tmp_path is not None and tmp_path.exists():
                    tmp_path.unlink(missing_ok=True)
                raise

    def checkpoint_branch_tip(
        self,
        *,
        granularity: CheckpointGranularity = CheckpointGranularity.USER_MESSAGE,
        branch_tip: str | None = None,
    ) -> str | None:
        checkpoint_ids = {
            str(entry["id"])
            for entry in self.entries(branch_tip=branch_tip)
            if self._is_checkpoint(entry, granularity) and isinstance(entry.get("id"), str)
        }
        target = branch_tip if branch_tip is not None else self._active_branch
        return self._nearest_checkpoint_ancestor(target, checkpoint_ids)

    def get_pending_tool_calls(
        self,
        *,
        branch_tip: str | None = None,
    ) -> list[tuple[str, dict[str, Any]]]:
        chain = self.entries(branch_tip=branch_tip)
        last_assistant: dict[str, Any] | None = None
        for entry in reversed(chain):
            if entry.get("kind") != "message":
                continue
            message = entry.get("message", {})
            if message.get("role") == "assistant" and message.get("tool_calls"):
                last_assistant = message
                break
        if last_assistant is None:
            return []

        answered: set[str] = set()
        for entry in chain:
            if entry.get("kind") != "message":
                continue
            message = entry.get("message", {})
            if message.get("role") == "tool" and message.get("tool_call_id"):
                answered.add(str(message["tool_call_id"]))

        return [
            (str(tool_call["id"]), tool_call)
            for tool_call in last_assistant.get("tool_calls", [])
            if tool_call.get("id") not in answered
        ]

    def delete_files(self) -> None:
        self._require_writer()
        if self._history_writer is not None:
            self._write_operation("delete", {})
            self.load()
            return
        if self._session_root.exists():
            shutil.rmtree(self._session_root)

    def mark_deprecated(self, entry_ids: Sequence[str], reason: str) -> list[str]:
        """Append a `mark_deprecated` event; callers pre-filter to valid ids.

        The event records only ids we actually recognize (and haven't been
        marked before), keeping the jsonl noise-free on retries. No-op when
        nothing new to mark, avoiding empty events on repeat calls.
        """
        new_ids = [
            eid
            for eid in entry_ids
            if isinstance(eid, str) and eid in self._by_id and eid not in self._deprecated_ids
        ]
        if not new_ids:
            return []
        event = {
            "kind": "mark_deprecated",
            "entry_ids": new_ids,
            "reason": str(reason),
        }
        normalized = self._normalize_entry(event)
        self._persist_raw(normalized)
        self._raw_entries.append(normalized)
        self._apply_loaded_entry(normalized)
        return new_ids

    def restore_deprecated(self, entry_ids: Sequence[str], reason: str) -> list[str]:
        """Append a `restore_deprecated` event to undo a previous mark."""
        restored_ids = [
            eid
            for eid in entry_ids
            if isinstance(eid, str) and eid in self._deprecated_ids
        ]
        if not restored_ids:
            return []
        event = {
            "kind": "restore_deprecated",
            "entry_ids": restored_ids,
            "reason": str(reason),
        }
        normalized = self._normalize_entry(event)
        self._persist_raw(normalized)
        self._raw_entries.append(normalized)
        self._apply_loaded_entry(normalized)
        return restored_ids

    def deprecated_ids(self, *, branch_tip: str | None = None) -> frozenset[str]:
        """返回"在指定分支上生效"的 deprecated id 集合。

        不传 branch_tip 时返回全局累积集（保留旧行为，供历史查询/诊断用）。
        传 branch_tip 时从 tip 反向走 parent_id 链，仅应用链上那些
        `kind="mark_deprecated"` / `kind="restore_deprecated"` 事件的净效果
        —— 这样 rewind 到 what-if rerun 之前的 checkpoint 后，rerun 当时
        append 的作废/恢复事件不在新分支的祖先链里，其效果不会被应用。
        """
        if branch_tip is None:
            return frozenset(self._deprecated_ids)
        collected: set[str] = set()
        restored: set[str] = set()
        visited: set[str] = set()
        current: str | None = branch_tip
        while current and current not in visited:
            visited.add(current)
            entry = self._by_id.get(current)
            if entry is None:
                break
            if entry.get("kind") == "restore_deprecated":
                ids = entry.get("entry_ids")
                if isinstance(ids, list):
                    for item in ids:
                        if isinstance(item, str):
                            restored.add(item)
            elif entry.get("kind") == "mark_deprecated":
                ids = entry.get("entry_ids")
                if isinstance(ids, list):
                    for item in ids:
                        if isinstance(item, str) and item not in restored:
                            collected.add(item)
            parent_id = entry.get("parent_id")
            current = parent_id if isinstance(parent_id, str) else None
        return frozenset(collected)

    def _normalize_entry(
        self,
        raw: dict[str, Any],
        *,
        branch_tip: str | None = None,
    ) -> dict[str, Any]:
        kind = str(raw.get("kind", "message"))
        if kind in {"session_header", "rewind_marker"}:
            raw.setdefault("timestamp", _now_iso())
            if kind == "session_header" and raw.get("id") is None:
                raw["id"] = _generate_id(set(self._by_id))
            return raw

        entry_id = raw.get("id")
        if not isinstance(entry_id, str) or not entry_id:
            entry_id = _generate_id(set(self._by_id))
            raw["id"] = entry_id
        raw.setdefault(
            "parent_id",
            branch_tip if branch_tip is not None else self._active_branch,
        )
        raw.setdefault("timestamp", _now_iso())
        raw.setdefault("loop_name", "root")
        if self._local_writes and self._history_writer is None and kind in EXTERNALIZED_MESSAGE_KINDS:
            message = raw.get("message")
            if isinstance(message, dict):
                raw["message"] = self._maybe_externalize_message(entry_id, message)
        return raw

    def _write_operation(self, operation: str, payload: dict[str, Any]) -> dict[str, Any]:
        assert self._history_writer is not None
        result = self._history_writer(self._session_id, operation, payload)
        record = result.get("record")
        if operation == "write":
            if not isinstance(record, dict) or not record.get("kind"):
                raise HistoryWriteRejected("History write has not been persisted")
            if record.get("kind") == "history_write_result" and record.get("status") != "applied":
                raise HistoryWriteRejected(str(record.get("status") or "History write rejected"))
        return result

    def _require_writer(self) -> None:
        if self._history_writer is None and not self._local_writes:
            raise RuntimeError("History is read-only until the R2 writer is bound")

    def _persist_raw(self, raw: dict[str, Any]) -> None:
        self._appendable = False
        self._require_writer()
        if self._history_writer is not None:
            write: dict[str, Any] = {"record": raw}
            if raw.get("kind") not in DETACHED_ANNOTATION_KINDS | {"session_header"}:
                write["branch_tip"] = self._active_branch or ""
            result = self._write_operation("write", {
                "command_id": uuid4().hex, "kind": "AppendRecord", "write": write,
            })
            persisted = dict(result["record"])
            raw.clear()
            raw.update(persisted)
            self._source_signature = history_stat_signature(self._session_file)
            return
        with _get_path_lock(self._session_file):
            if not self._dir_ensured:
                self._session_file.parent.mkdir(parents=True, exist_ok=True)
                self._dir_ensured = True
            with self._session_file.open("a", encoding="utf-8") as handle:
                handle.write(json.dumps(raw, ensure_ascii=False) + "\n")
            self._source_signature = history_stat_signature(self._session_file)

    def _apply_loaded_entry(self, raw: dict[str, Any]) -> None:
        kind = raw.get("kind")
        if kind in DETACHED_ANNOTATION_KINDS:
            self._annotations.append(raw)
            return
        if kind == "rewind_marker":
            target = raw.get("target_id")
            self._active_branch = target if isinstance(target, str) else None
            return
        if kind in {"session_header", "run_start", "step_start", "step_end", "loop_started", "loop_ended", "run_end", "run_rejected", "truncate"}:
            return
        if kind == "mark_deprecated":
            ids = raw.get("entry_ids")
            if isinstance(ids, list):
                for item in ids:
                    if isinstance(item, str):
                        self._deprecated_ids.add(item)
            entry_id = raw.get("id")
            if isinstance(entry_id, str):
                self._by_id[entry_id] = raw
                self._ordered_ids.append(entry_id)
                self._active_branch = entry_id
            return
        if kind == "restore_deprecated":
            ids = raw.get("entry_ids")
            if isinstance(ids, list):
                for item in ids:
                    if isinstance(item, str):
                        self._deprecated_ids.discard(item)
            entry_id = raw.get("id")
            if isinstance(entry_id, str):
                self._by_id[entry_id] = raw
                self._ordered_ids.append(entry_id)
                self._active_branch = entry_id
            return
        entry_id = raw.get("id")
        if not isinstance(entry_id, str):
            return
        self._by_id[entry_id] = raw
        self._ordered_ids.append(entry_id)
        if raw.get("activate_branch") is not False:
            self._active_branch = entry_id

    def materialize_entries(self, entries: list[dict[str, Any]]) -> list[dict[str, Any]]:
        return [self._materialize_entry(entry) for entry in entries]

    def _materialize_entry(
        self,
        raw: dict[str, Any],
        *,
        materialize_external: bool = True,
    ) -> dict[str, Any]:
        entry = dict(raw)
        if (
            materialize_external
            and raw.get("kind") in EXTERNALIZED_MESSAGE_KINDS
            and isinstance(raw.get("message"), dict)
        ):
            entry["message"] = self._maybe_internalize_message(raw["message"])
        return entry

    def _maybe_externalize_message(
        self,
        entry_id: str,
        message: dict[str, Any],
    ) -> dict[str, Any]:
        content = message.get("content", "")
        if not isinstance(content, str) or len(content.encode("utf-8")) <= TOOL_RESULT_THRESHOLD:
            return message
        self._tool_results_dir.mkdir(parents=True, exist_ok=True)
        path = self._tool_results_dir / f"{entry_id}.txt"
        path.write_text(content, encoding="utf-8")
        result = dict(message)
        result["content"] = f"{FILE_REF_PREFIX}{entry_id}.txt"
        return result

    def _maybe_internalize_message(self, message: dict[str, Any]) -> dict[str, Any]:
        text = self.read_externalized(message.get("content", ""))
        if text is None:
            return message
        result = dict(message)
        result["content"] = text
        return result

    def read_externalized(self, content: Any) -> str | None:
        """把 ``__FILE__:`` 引用读回正文；不是引用、或文件已不在时返回 None。

        ``entries(materialize_external=False)`` 是为整份历史的 IO 省钱；确实要判
        某一条正文的调用方（目录判"这条超长用户发言是不是内部提示"）可以按单条
        读回，不必因此把整条时间线都物化。
        """
        if not isinstance(content, str) or not content.startswith(FILE_REF_PREFIX):
            return None
        path = self._tool_results_dir / content[len(FILE_REF_PREFIX) :]
        if not path.exists():
            return None
        return path.read_text(encoding="utf-8")

    def _is_checkpoint(
        self,
        entry: dict[str, Any],
        granularity: CheckpointGranularity,
    ) -> bool:
        if entry.get("kind") in DETACHED_ANNOTATION_KINDS:
            return False
        if granularity is CheckpointGranularity.ANY:
            return True
        if entry.get("kind") != "message":
            return False
        message = entry.get("message", {})
        role = message.get("role")
        if granularity is CheckpointGranularity.USER_MESSAGE:
            return role == "user" and not _is_system_reminder(message.get("content", ""))
        if granularity is CheckpointGranularity.TOOL_CALL:
            return role == "assistant" and bool(message.get("tool_calls"))
        return False

    def _checkpoint_preview(self, entry: dict[str, Any]) -> str:
        if entry.get("kind") != "message":
            return str(entry.get("kind", ""))
        message = entry.get("message", {})
        if message.get("role") == "assistant" and message.get("tool_calls"):
            names = [
                str(tool_call.get("function", {}).get("name", ""))
                for tool_call in message["tool_calls"]
            ]
            return ", ".join(name for name in names if name)
        return _extract_text(message.get("content", ""))[:80]

    def _nearest_checkpoint_ancestor(
        self,
        entry_id: Any,
        checkpoint_ids: set[str],
    ) -> str | None:
        current = entry_id if isinstance(entry_id, str) else None
        visited: set[str] = set()
        while current and current not in visited:
            if current in checkpoint_ids:
                return current
            visited.add(current)
            parent_id = self._by_id.get(current, {}).get("parent_id")
            current = parent_id if isinstance(parent_id, str) else None
        return None

    def _turn_end_target(self, checkpoint_id: str) -> str:
        children_map = self._children_map()
        current = checkpoint_id

        while True:
            next_child = self._next_turn_child(current, children_map)
            if next_child is None:
                return current
            next_entry = self._by_id.get(next_child)
            if self._is_user_message_entry(next_entry):
                return current
            current = next_child

    def _children_map(self) -> dict[str, list[str]]:
        children_map: dict[str, list[str]] = {}
        for entry in self._by_id.values():
            parent_id = entry.get("parent_id")
            entry_id = entry.get("id")
            if isinstance(parent_id, str) and isinstance(entry_id, str):
                children_map.setdefault(parent_id, []).append(entry_id)
        return children_map

    def _next_turn_child(
        self,
        entry_id: str,
        children_map: dict[str, list[str]],
    ) -> str | None:
        children = children_map.get(entry_id, [])
        if not children:
            return None
        if self._active_branch == entry_id:
            return None
        if isinstance(self._active_branch, str):
            for child_id in children:
                if self._is_ancestor(child_id, self._active_branch):
                    return child_id
        if len(children) == 1:
            return children[0]
        return None

    def _is_ancestor(self, ancestor_id: str, descendant_id: str) -> bool:
        current = descendant_id
        visited: set[str] = set()
        while current and current not in visited:
            if current == ancestor_id:
                return True
            visited.add(current)
            parent_id = self._by_id.get(current, {}).get("parent_id")
            current = parent_id if isinstance(parent_id, str) else ""
        return False

    def _is_user_message_entry(self, entry: dict[str, Any] | None) -> bool:
        """
        turn 边界判断：下一个 user role 消息（kind=message 或 compaction）到来即视为新 turn 起点。
        compaction 条目是一条结构化的"压缩边界"消息，它 role=user 且代表整段历史的压缩点，
        turn_end rewind 不得穿越它。
        """
        if not isinstance(entry, dict):
            return False
        if entry.get("kind") not in {"message", "compaction"}:
            return False
        message = entry.get("message", {})
        return isinstance(message, dict) and message.get("role") == "user"
