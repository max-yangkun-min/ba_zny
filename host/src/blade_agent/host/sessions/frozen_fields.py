"""Explicit single-run frozen field resolution. Generic readers never hydrate."""

from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import re
import stat
from typing import Any

from pydantic_core import SchemaValidator, core_schema

_DIGEST = re.compile(r"^[a-f0-9]{64}$")
_TOOL_RESULT_DIGEST = re.compile(r"^([a-f0-9]{64})\.txt$")
_EXTERNALIZED_KINDS = frozenset({"message", "context", "planning_summary", "compaction"})
_FILE_REF_PREFIX = "__FILE__:"
_OBJECT_FIELDS = frozenset({"tool_intent_only", "plan_progress_provider", "provider"})
_FIELDS = frozenset({"tools", "tool_specs", "system_prompt"}) | _OBJECT_FIELDS
_REFS = SchemaValidator(core_schema.typed_dict_schema({
    "kind": core_schema.typed_dict_field(core_schema.any_schema(), required=False),
    "message": core_schema.typed_dict_field(core_schema.any_schema(), required=False),
    "run_spec_fields": core_schema.typed_dict_field(core_schema.any_schema(), required=False),
}, total=False))


def frozen_field_refs_json(raw: bytes) -> dict[str, str]:
    return frozen_field_refs(_REFS.validate_json(raw))


def history_export_refs_json(raw: bytes) -> tuple[dict[str, str], str | None]:
    record = _REFS.validate_json(raw)
    return frozen_field_refs(record), tool_result_ref(record)


def tool_result_ref(record: dict[str, Any]) -> str | None:
    if record.get("kind") not in _EXTERNALIZED_KINDS:
        return None
    message = record.get("message")
    if not isinstance(message, dict):
        return None
    content = message.get("content")
    if not isinstance(content, str) or not content.startswith(_FILE_REF_PREFIX):
        return None
    name = content.removeprefix(_FILE_REF_PREFIX)
    if (
        not name
        or name in {".", ".."}
        or name.startswith(".")
        or name.endswith(".lock")
        or any(ch in name for ch in ("/", "\\", ":", "\x00"))
    ):
        raise ValueError("invalid tool result reference")
    return name


def read_tool_result(history_dir: Path, name: str) -> bytes:
    if (
        not name
        or name in {".", ".."}
        or name.startswith(".")
        or name.endswith(".lock")
        or any(ch in name for ch in ("/", "\\", ":", "\x00"))
    ):
        raise ValueError("invalid tool result reference")
    if os.name == "nt":
        from .history_guard_windows import read_history_file
        data = read_history_file(history_dir / "tool-results" / name)
    else:
        data = _read_posix_subdir_file(history_dir, "tool-results", name)
    try:
        data.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise ValueError("tool result is not valid UTF-8") from exc
    match = _TOOL_RESULT_DIGEST.fullmatch(name)
    if match and hashlib.sha256(data).hexdigest() != match.group(1):
        raise ValueError("tool result content does not match its digest")
    return data


def frozen_field_refs(record: dict[str, Any]) -> dict[str, str]:
    if "run_spec_fields" not in record:
        return {}
    refs = record["run_spec_fields"]
    if not isinstance(refs, dict) or refs.get("version") != 1 or isinstance(refs.get("version"), bool):
        raise ValueError("invalid frozen run fields version")
    fields = refs.get("fields")
    if not isinstance(fields, dict) or not fields:
        raise ValueError("invalid frozen run fields")
    if any(key not in _FIELDS or not isinstance(value, str) or not _DIGEST.fullmatch(value)
           for key, value in fields.items()):
        raise ValueError("invalid frozen run field reference")
    return fields


def read_frozen_field(history_dir: Path, digest: str) -> bytes:
    if not _DIGEST.fullmatch(digest):
        raise ValueError("invalid frozen run field digest")
    if os.name == "nt":
        from .history_guard_windows import read_history_file
        data = read_history_file(history_dir / "run-spec-fields" / (digest + ".json"))
    else:
        data = _read_posix_field(history_dir, digest)
    if hashlib.sha256(data).hexdigest() != digest:
        raise ValueError("frozen run field content does not match its digest")
    json.loads(data)
    return data


def _read_posix_field(history_dir: Path, digest: str) -> bytes:
    return _read_posix_subdir_file(history_dir, "run-spec-fields", digest + ".json")


def _read_posix_subdir_file(history_dir: Path, subdir: str, filename: str) -> bytes:
    nofollow = getattr(os, "O_NOFOLLOW", 0)
    directory = getattr(os, "O_DIRECTORY", 0)
    parent = os.open(history_dir, os.O_RDONLY | directory | nofollow)
    try:
        child = os.open(subdir, os.O_RDONLY | directory | nofollow, dir_fd=parent)
        try:
            fd = os.open(filename, os.O_RDONLY | nofollow, dir_fd=child)
        finally:
            os.close(child)
        with os.fdopen(fd, "rb") as handle:
            if not stat.S_ISREG(os.fstat(handle.fileno()).st_mode):
                raise ValueError(f"{subdir} entry is not a regular file")
            data = handle.read()
    finally:
        os.close(parent)
    return data


def resolve_frozen_run_spec(history_dir: Path, record: dict[str, Any]) -> dict[str, Any]:
    spec = dict(record["run_spec"])
    for field, digest in frozen_field_refs(record).items():
        if field in spec:
            raise ValueError("frozen run field is both inline and referenced")
        value = json.loads(read_frozen_field(history_dir, digest))
        expected_type = str if field == "system_prompt" else dict if field in _OBJECT_FIELDS else list
        if (value is not None or field == "system_prompt") and not isinstance(value, expected_type):
            raise ValueError("invalid frozen run field type: " + field)
        spec[field] = value
    return spec
