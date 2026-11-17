"""Body-free directory for runner preparation; JSONL remains the source of truth."""

from __future__ import annotations

from dataclasses import replace
import hashlib
import json
import os
from typing import Any

from pydantic import ValidationError

from blade_agent.host.runner_reads import runner_read
from blade_agent.host.prompting.context_projector import (
    PriorContextState, _context_value_from_entry, _index_context_entries,
)
from .context import ContextBuilder
from .history import JsonlHistoryStore
from .prepare_metadata import continuation_fields, record_metadata


class ProjectedSpec(dict):
    """Only run-selection metadata; values are read after selection."""

    def __init__(self, metadata: dict[str, Any], offset: int, length: int) -> None:
        super().__init__(metadata)
        self.offset, self.length = offset, length


class PrepareHistoryStore(JsonlHistoryStore):
    """Reuse canonical node/control and fold semantics with body-free records.

    Directory memory is O(nodes), not O(history payload). A cold
    build scans and validates all bytes and allocates one physical line at a
    time. Selected values are checked against the snapshot before and after IO.
    """

    def load(self, *, base_store: JsonlHistoryStore | None = None) -> bool:
        self._locations: dict[str, tuple[int, int]] = {}
        self._raw_entries = []
        self._by_id = {}
        self._ordered_ids = []
        self._annotations = []
        self._active_branch = None
        self._deprecated_ids = set()
        self._loaded_offset = 0
        self._appendable = True
        digest = hashlib.sha256()
        try:
            with self._session_file.open("rb") as handle:
                initial = os.fstat(handle.fileno())
                remaining = initial.st_size
                offset = 0
                if (isinstance(base_store, PrepareHistoryStore) and base_store._identity is not None
                        and (initial.st_dev, initial.st_ino) == base_store._identity[:2]
                        and initial.st_size >= base_store._loaded_offset and base_store._appendable):
                    prefix_remaining = base_store._loaded_offset
                    while prefix_remaining:
                        chunk = handle.read(min(prefix_remaining, 1 << 20))
                        if not chunk:
                            break
                        digest.update(chunk)
                        prefix_remaining -= len(chunk)
                    if prefix_remaining == 0 and digest.hexdigest() == base_store.fingerprint:
                        offset = base_store._loaded_offset
                        remaining -= offset
                        self._locations = dict(base_store._locations)
                        self._raw_entries = list(base_store._raw_entries)
                        self._by_id = dict(base_store._by_id)
                        self._ordered_ids = list(base_store._ordered_ids)
                        self._annotations = list(base_store._annotations)
                        self._active_branch = base_store._active_branch
                        self._deprecated_ids = set(base_store._deprecated_ids)
                    else:
                        handle.seek(0)
                        digest = hashlib.sha256()
                while remaining:
                    line = handle.readline(remaining)
                    if not line:
                        raise RuntimeError("history changed while building directory")
                    remaining -= len(line)
                    self._appendable = line.endswith(b"\n")
                    digest.update(line)
                    try:
                        metadata = record_metadata(line)
                    except (ValueError, RecursionError) as exc:
                        # The narrow parser reports encoding failures as
                        # ValueError too. Match the old reader's UTF-8 boundary:
                        # only an unfinished final character can be ignored.
                        try:
                            line.decode("utf-8")
                        except UnicodeDecodeError as encoding_error:
                            if remaining == 0 and encoding_error.reason == "unexpected end of data":
                                offset += len(line)
                                continue
                            raise encoding_error from None
                        # A parser limit does not establish malformed JSON.
                        # Fail explicitly rather than select an older run/user;
                        # decoding all skipped payloads would defeat projection.
                        if isinstance(exc, RecursionError) or (
                            isinstance(exc, ValidationError) and any(
                                error.get("ctx", {}).get("error", "").startswith("recursion limit exceeded")
                                for error in exc.errors(include_url=False, include_input=False)
                            )
                        ):
                            raise RuntimeError("history exceeds prepare JSON nesting limit") from None
                        offset += len(line)
                        continue
                    if metadata.get("kind") == "run_start" and isinstance(metadata.get("run_spec"), dict):
                        metadata["run_spec"] = ProjectedSpec(metadata["run_spec"], offset, len(line))
                    self._raw_entries.append(metadata)
                    self._apply_loaded_entry(metadata)
                    if isinstance(metadata.get("id"), str):
                        self._locations[metadata["id"]] = (offset, len(line))
                    offset += len(line)
                self._loaded_offset = offset
                self._identity = (initial.st_dev, initial.st_ino, initial.st_size, initial.st_mtime_ns)
        except FileNotFoundError:
            self._identity = None
        self.fingerprint = digest.hexdigest()
        self._source_signature = "missing" if self._identity is None else f"{self._identity[2]}:{self._identity[3]}"
        return self._identity is not None

    def validate(self) -> None:
        digest = hashlib.sha256()
        try:
            with self._session_file.open("rb") as handle:
                stat = os.fstat(handle.fileno())
                identity = (stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns)
                for chunk in iter(lambda: handle.read(1 << 20), b""):
                    digest.update(chunk)
        except FileNotFoundError:
            identity = None
        if identity != self._identity or digest.hexdigest() != self.fingerprint:
            raise RuntimeError("history changed during preparation")

    def validate_prefix(self) -> None:
        """An owned child can prepare while siblings append their own output."""
        if self._identity is None:
            self.validate()
            return
        digest = hashlib.sha256()
        with self._session_file.open("rb") as handle:
            stat = os.fstat(handle.fileno())
            if (stat.st_dev, stat.st_ino) != self._identity[:2] or stat.st_size < self._loaded_offset:
                raise RuntimeError("history changed during preparation")
            remaining = self._loaded_offset
            while remaining:
                chunk = handle.read(min(remaining, 1 << 20))
                if not chunk:
                    raise RuntimeError("history changed during preparation")
                digest.update(chunk)
                remaining -= len(chunk)
        if digest.hexdigest() != self.fingerprint:
            raise RuntimeError("history changed during preparation")

    @runner_read
    def validate_read(self) -> None:
        """One initial check per request; the response performs a fresh check."""
        self.validate_prefix()

    def continuation(self, spec: ProjectedSpec, names: set[str]) -> dict[str, Any]:
        self.validate_read()
        with self._session_file.open("rb") as handle:
            handle.seek(spec.offset)
            result = continuation_fields(handle.read(spec.length), names)
        self.validate_read()
        return result

    def read_record(self, entry: dict[str, Any]) -> dict[str, Any]:
        offset, length = self._locations[entry["id"]]
        with self._session_file.open("rb") as handle:
            handle.seek(offset)
            raw = handle.read(length)
        return json.loads(raw)

    def last_user(self, branch_tip: str | None) -> dict[str, Any] | None:
        self.validate_read()
        for entry in reversed(self.branch_records(branch_tip=branch_tip)):
            if (entry.get("kind") == "message" and isinstance(entry.get("message"), dict)
                    and entry["message"].get("role") == "user"):
                value = self._materialize_entry(self.read_record(entry))
                self.validate_read()
                return value["message"]
        return None

    def prior_values(self, branch_tip: str | None, names: frozenset[str] | None = None) -> PriorContextState:
        self.validate_read()
        raw = self.branch_records(branch_tip=branch_tip)
        visible = ContextBuilder(self)._fold_context_entries(raw)
        _, latest = _index_context_entries(raw, "root")
        _, shown = _index_context_entries(visible, "root")
        values = {}
        for name, entry in latest.items():
            if names is not None and name not in names:
                continue
            values[name] = replace(
                _context_value_from_entry(self.read_record(entry)),
                model_visible=name in shown and shown[name].get("data", {}).get("action") != "removed",
            )
        self.validate_read()
        return PriorContextState(values=values)
