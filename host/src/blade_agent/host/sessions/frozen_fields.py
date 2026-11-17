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
_FIELDS = frozenset({"tools", "tool_specs", "system_prompt"})
_REFS = SchemaValidator(core_schema.typed_dict_schema({
    "run_spec_fields": core_schema.typed_dict_field(core_schema.any_schema(), required=False),
}, total=False))


def frozen_field_refs_json(raw: bytes) -> dict[str, str]:
    return frozen_field_refs(_REFS.validate_json(raw))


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
    nofollow = getattr(os, "O_NOFOLLOW", 0)
    directory = getattr(os, "O_DIRECTORY", 0)
    parent = os.open(history_dir, os.O_RDONLY | directory | nofollow)
    try:
        child = os.open("run-spec-fields", os.O_RDONLY | directory | nofollow, dir_fd=parent)
        try:
            fd = os.open(digest + ".json", os.O_RDONLY | nofollow, dir_fd=child)
        finally:
            os.close(child)
        with os.fdopen(fd, "rb") as handle:
            if not stat.S_ISREG(os.fstat(handle.fileno()).st_mode):
                raise ValueError("frozen run field is not a regular file")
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
        if ((field == "system_prompt" and not isinstance(value, str))
                or (field != "system_prompt" and value is not None and not isinstance(value, list))):
            raise ValueError("invalid frozen run field type: " + field)
        spec[field] = value
    return spec
