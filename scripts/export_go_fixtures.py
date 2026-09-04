#!/usr/bin/env python3
"""Export deterministic, redacted fixtures for the Python/Go migration.

The exporter only reads a workspace and its SQLite database.  It never calls a
remote service and refuses paths outside the supplied workspace.  A fixture is
safe to commit only after this script has produced the redacted manifest.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import shutil
import sqlite3
import tempfile
from pathlib import Path
from typing import Any

SENSITIVE = re.compile(r"(secret|password|passwd|cookie|authorization|api[-_]?key|access[-_]?key|private[-_]?key|auth[-_]?token|auth[-_]?secret|email|access_token|refresh_token|credential|bearer|x[-_]?auth|dsn|connection[-_]?string)", re.I)
ID_KEYS = {"user_id", "owner_id", "created_by"}
STRUCTURAL_KEYS = {
    "id", "session_id", "parent_session_id", "parent_id", "target_id", "kind", "role", "status", "state",
    "type", "name", "tool_name", "tool_call_id", "call_id", "finish_reason",
    "created_at", "updated_at", "timestamp", "sequence", "index", "version",
    "model", "provider", "mode", "method", "path", "format", "mime_type", "loop_name",
    "source", "key", "form", "action", "data", "contribution_name", "revision",
    "from", "to", "start_entry_id", "end_entry_id", "trigger", "forced_retry",
}
STRUCTURAL_ENUM_KEYS = {
    "kind", "role", "status", "state", "type", "finish_reason", "form", "action",
    "mode", "trigger", "from", "to", "method", "format", "mime_type", "provider",
}
STRUCTURAL_ID_KEYS = {
    "id", "session_id", "parent_session_id", "parent_id", "target_id", "tool_call_id",
    "call_id", "contribution_name", "key", "start_entry_id", "end_entry_id",
}
TIMESTAMP_KEYS = {"created_at", "updated_at", "timestamp"}
TIMESTAMP_VALUE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$")
JSON_COLUMNS = {"session_env", "replay_state"}
USAGE_METRIC = re.compile(
    r"^(?:tokens_(?:before|after)|tokens_used|token_diff|first_token_delivery_ms|first_token_ms|"
    r"(?:max_tokens|max_completion_tokens|max_tokens_field)|"
    r"(?:prompt|completion|cached|input|output|total|reasoning|audio|accepted_prediction|rejected_prediction)_tokens(?:_details)?)$"
)
ASSIGNMENT = re.compile(r"(?i)(api[-_]?key|access[-_]?key|private[-_]?key|auth[-_]?token|auth[-_]?secret|token|password|passwd|secret|credential|cookie|authorization|dsn|connection[-_]?string)\s*=\s*([^\s,;\"'{}\[\]]+)")
COLON_CREDENTIAL = re.compile(r"(?i)(x-api-key|api[-_]?key|access[-_]?key|private[-_]?key|auth[-_]?token|auth[-_]?secret|token|password|passwd|secret|credential|cookie|authorization|dsn|connection[-_]?string)\s*:\s*([^\s,;\"'{}\[\]]+)")
QUOTED_CREDENTIAL = re.compile(r'''(?i)(x-api-key|api[-_]?key|access[-_]?key|private[-_]?key|auth[-_]?token|auth[-_]?secret|token|password|passwd|secret|credential|cookie|authorization|dsn|connection[-_]?string)\s*([=:])\s*(["'])(.*?)\3''', re.DOTALL)
AUTH_HEADER = re.compile(r"(?im)(authorization\s*:\s*)[^\r\n]+")
PRIVATE_KEY = re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?-----END [A-Z0-9 ]*PRIVATE KEY-----", re.DOTALL)
PROVIDER_TOKEN = re.compile(
    r"(?<![A-Za-z0-9_-])(?:sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{20,}|(?:AKIA|ASIA)[A-Z0-9]{16})(?![A-Za-z0-9_-])"
)
URL_CREDENTIAL = re.compile(r"(?P<prefix>[A-Za-z][A-Za-z0-9+.-]*://)[^/@\s]+:[^/@\s]+@")
EMAIL_ADDRESS = re.compile(r"(?<![\w.+-])[\w.!#$%&'*+/=?^`{|}~-]+@(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}(?![\w.-])")


class _RawNumber(str):
    """JSON number token retained verbatim while surrounding values are redacted."""


def _dump_json(value: Any, **kwargs: Any) -> str:
    numbers: dict[str, str] = {}
    counter = 0
    forbidden = json.dumps(value, default=str)

    def mark(item: Any) -> Any:
        nonlocal counter
        if isinstance(item, _RawNumber):
            marker = f"__RAW_JSON_NUMBER_{counter}__"
            while marker in forbidden:
                counter += 1
                marker = f"__RAW_JSON_NUMBER_{counter}__"
            counter += 1
            numbers[marker] = str(item)
            return marker
        if isinstance(item, dict):
            return {key: mark(child) for key, child in item.items()}
        if isinstance(item, list):
            return [mark(child) for child in item]
        return item

    encoded = json.dumps(mark(value), **kwargs)
    for marker, number in numbers.items():
        encoded = encoded.replace(json.dumps(marker), number)
    return encoded


def _loads_json(text: str) -> Any:
    def reject_constant(value: str) -> Any:
        raise json.JSONDecodeError(f"non-standard JSON constant: {value}", text, 0)

    return json.loads(text, parse_int=_RawNumber, parse_float=_RawNumber, parse_constant=reject_constant)


def _is_usage_metric(key: str, value: Any) -> bool:
    """Recognize numeric usage telemetry without exempting credential strings."""
    if not USAGE_METRIC.fullmatch(key.lower()):
        return False
    if key.lower() == "max_tokens_field" and value in {"max_tokens", "max_completion_tokens"}:
        return True

    def numeric_shape(item: Any) -> bool:
        if isinstance(item, bool):
            return False
        if isinstance(item, _RawNumber) or isinstance(item, (int, float)) or item is None:
            return True
        if isinstance(item, dict):
            return all(numeric_shape(child) for child in item.values())
        if isinstance(item, list):
            return all(numeric_shape(child) for child in item)
        return False

    return numeric_shape(value)


def _redact_structural_string(key: str, value: str, workspace: Path) -> str:
    """Keep only known control semantics; unknown structural strings fail closed."""
    cleaned = redact(value, workspace=workspace, strict=False)
    if cleaned != value:
        return cleaned
    if key.lower() in TIMESTAMP_KEYS and TIMESTAMP_VALUE.fullmatch(value):
        return value
    if key.lower() in STRUCTURAL_ENUM_KEYS or key.lower() in STRUCTURAL_ID_KEYS:
        return value
    return "<redacted>"


def redact(value: Any, *, workspace: Path, strict: bool = False) -> Any:
    """Recursively redact secrets and stable machine-specific identifiers."""
    if isinstance(value, dict):
        result = {}
        for key, item in value.items():
            key_text = str(key)
            output_key = "<redacted>" if strict and PROVIDER_TOKEN.search(key_text) else key
            if strict and key_text.lower() in STRUCTURAL_KEYS:
                # Preserve protocol shape, but never trust a retained value
                # (nested objects still recurse through the same policy).
                if isinstance(item, str):
                    result[output_key] = _redact_structural_string(key_text, item, workspace)
                else:
                    result[output_key] = redact(item, workspace=workspace, strict=True)
            elif _is_usage_metric(key_text, item):
                result[output_key] = item
            elif SENSITIVE.search(key_text) or "token" in key_text.lower():
                result[output_key] = "<redacted>"
            elif key_text.lower() == "created_by" and item == "sandbox":
                result[output_key] = item
            elif key in ID_KEYS or str(key).lower().endswith(("_user_id", "_owner_id")):
                result[output_key] = "<user>"
            else:
                result[output_key] = redact(item, workspace=workspace, strict=strict)
        return result
    if isinstance(value, list):
        return [redact(item, workspace=workspace, strict=strict) for item in value]
    if isinstance(value, _RawNumber):
        return value
    if isinstance(value, str):
        text = value.replace(str(workspace), "<workspace>")
        stripped = text.strip()
        try:
            parsed = _loads_json(stripped)
            if strict and not isinstance(parsed, (dict, list)):
                return "<redacted>"
            return _dump_json(redact(parsed, workspace=workspace, strict=strict), ensure_ascii=False, sort_keys=True)
        except json.JSONDecodeError:
            # Ordinary logs may not be JSON; sanitize them as free text below.
            pass

        decoder = json.JSONDecoder(parse_int=_RawNumber, parse_float=_RawNumber)
        fragments: list[str] = []
        cursor = 0
        while cursor < len(text):
            if text[cursor] in "{[":
                try:
                    parsed, end = decoder.raw_decode(text, cursor)
                except json.JSONDecodeError:
                    pass
                else:
                    fragments.append(text[:cursor])
                    fragments.append(_dump_json(redact(parsed, workspace=workspace, strict=strict), ensure_ascii=False, sort_keys=True))
                    text = text[end:]
                    cursor = 0
                    continue
            cursor += 1
        if fragments:
            fragments.append(text)
            text = "".join(fragments)
        credential_before = text
        text = re.sub(r"(?:Bearer\s+)[^\s]+", "Bearer <redacted>", text, flags=re.I)
        text = AUTH_HEADER.sub(lambda match: f"{match.group(1)}<redacted>", text)
        text = QUOTED_CREDENTIAL.sub(lambda match: f"{match.group(1)}{match.group(2)}{match.group(3)}<redacted>{match.group(3)}", text)
        text = ASSIGNMENT.sub(lambda match: f"{match.group(1)}=<redacted>", text)
        text = COLON_CREDENTIAL.sub(lambda match: f"{match.group(1)}:<redacted>", text)
        text = PRIVATE_KEY.sub("<redacted-private-key>", text)
        text = PROVIDER_TOKEN.sub("<redacted-provider-token>", text)
        text = URL_CREDENTIAL.sub(lambda match: f"{match.group('prefix')}<redacted>@", text)
        text = EMAIL_ADDRESS.sub("<redacted-email>", text)
        credential_redacted = text != credential_before
        # A quote/value left after a replacement indicates malformed or
        # escaped quoting; do not preserve any surrounding untrusted text.
        if credential_redacted and re.search(r"<redacted>[\"'][A-Za-z0-9_./+=-]", text):
            return "<redacted>"
        if credential_redacted:
            return "<redacted>" if strict else text
        if "<redacted>" in text and re.search(
            r"(?i)\b(?:password|passwd|secret|credential|authorization|token|"
            r"api[-_]?key|access[-_]?key|private[-_]?key|dsn|connection[-_]?string)\b",
            text,
        ):
            return text
        # Free-form history/tool content is untrusted.  If credential
        # semantics remain after the structured/known-format passes, retain
        # no surrounding text: a blacklist cannot prove the value is safe.
        if strict:
            return "<redacted>"
        if re.search(
            r"(?i)\b(?:password|passwd|secret|credential|authorization|token|"
            r"api[-_]?key|access[-_]?key|private[-_]?key|dsn|connection[-_]?string)\b",
            text,
        ):
            return "<redacted>"
        return text
    return value


def _copy_tree(source: Path, destination: Path, workspace: Path, manifest_prefix: str = "") -> list[dict[str, Any]]:
    if not source.exists():
        return []
    if source.is_symlink() or not source.resolve().is_relative_to(workspace):
        raise ValueError(f"fixture source escapes workspace or is symlink: {source}")
    files = []
    paths = [source] if source.is_file() else sorted(source.rglob("*"))
    for path in paths:
        if path.is_symlink():
            raise ValueError(f"fixture source contains symlink: {path}")
        if not path.is_file():
            continue
        if "checkpoints" in path.relative_to(source if source.is_dir() else source.parent).parts and "blobs" in path.relative_to(source if source.is_dir() else source.parent).parts:
            raise ValueError(f"checkpoint blob cannot be exported without redaction: {path}")
        if "tool-results" in path.relative_to(source if source.is_dir() else source.parent).parts and path.suffix not in {".json", ".jsonl", ".txt"}:
            raise ValueError(f"opaque tool result cannot be exported without redaction: {path}")
        relative_to_history = path.relative_to(source if source.is_dir() else source.parent)
        if "checkpoints" in relative_to_history.parts and "blobs" in relative_to_history.parts:
            raise ValueError(f"checkpoint blob cannot be exported without redaction: {path}")
        if "tool-results" in path.parts and path.suffix not in {".json", ".jsonl", ".txt"}:
            raise ValueError(f"opaque tool result cannot be exported without redaction: {path}")
        relative = path.relative_to(workspace)
        target = destination / path.name if source.is_file() else destination / path.relative_to(source)
        target.parent.mkdir(parents=True, exist_ok=True)
        if path.name == "session.jsonl":
            lines = []
            for line in path.read_text(encoding="utf-8").splitlines():
                if line.strip():
                    lines.append(_dump_json(redact(_loads_json(line), workspace=workspace, strict=True), ensure_ascii=False, sort_keys=True))
            target.write_text("\n".join(lines) + ("\n" if lines else ""), encoding="utf-8")
        elif path.suffix in {".json", ".jsonl", ".txt"}:
            raw = path.read_bytes()
            try:
                decoded = raw.decode("utf-8")
                if path.suffix == ".jsonl":
                    decoded = "\n".join(_dump_json(redact(_loads_json(line), workspace=workspace, strict=True), ensure_ascii=False, sort_keys=True) for line in decoded.splitlines() if line.strip()) + "\n"
                elif path.suffix == ".json":
                    decoded = _dump_json(redact(_loads_json(decoded), workspace=workspace, strict=True), ensure_ascii=False, sort_keys=True, indent=2) + "\n"
                else:
                    stripped = decoded.strip()
                    if stripped.startswith(("{", "[")):
                        try:
                            decoded = _dump_json(redact(_loads_json(stripped), workspace=workspace, strict=True), ensure_ascii=False, sort_keys=True, indent=2) + "\n"
                        except json.JSONDecodeError:
                            decoded = redact(decoded, workspace=workspace, strict=True)
                    else:
                        decoded = redact(decoded, workspace=workspace, strict=True)
                target.write_text(decoded, encoding="utf-8")
            except UnicodeDecodeError as exc:
                raise ValueError(f"structured fixture file is not UTF-8: {path}") from exc
            except json.JSONDecodeError as exc:
                raise ValueError(f"malformed structured fixture file: {path}") from exc
        else:
            raise ValueError(f"opaque history artifact cannot be exported: {path}")
        artifact_path = path.name if source.is_file() else path.relative_to(source).as_posix()
        files.append({"path": f"{manifest_prefix}{artifact_path}" if manifest_prefix else relative.as_posix(), "sha256": hashlib.sha256(target.read_bytes()).hexdigest()})
    return files


def _database_rows(database: Path, session_ids: set[str], destination: Path, workspace: Path) -> None:
    if not database.exists():
        return
    conn = sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)
    try:
        tables = [row[0] for row in conn.execute("select name from sqlite_master where type='table' order by name")]
        output: dict[str, list[dict[str, Any]]] = {}
        for table in tables:
            columns = [row[1] for row in conn.execute(f'pragma table_info("{table}")')]
            scope_column = "session_id" if "session_id" in columns else "id" if table == "sessions" and "id" in columns else None
            if scope_column is None:
                continue
            pk_columns = [row[1] for row in conn.execute(f'pragma table_info("{table}")') if row[5]]
            order_by = ", ".join(f'"{column}"' for column in dict.fromkeys([scope_column, *pk_columns]))
            rows = conn.execute(f'select * from "{table}" where "{scope_column}" in ({",".join("?" for _ in session_ids)}) order by {order_by}', tuple(session_ids)).fetchall() if session_ids else []
            records = []
            for row in rows:
                record = dict(zip(columns, row))
                for key, value in list(record.items()):
                    if isinstance(value, str) and value and (key.endswith(("_json", "_body")) or key in JSON_COLUMNS):
                        try:
                            record[key] = _dump_json(redact(_loads_json(value), workspace=workspace, strict=True), ensure_ascii=False, sort_keys=True)
                        except json.JSONDecodeError as exc:
                            raise ValueError(f"malformed JSON database column: {table}.{key}") from exc
                records.append(redact(record, workspace=workspace, strict=True))
            output[table] = records
        (destination / "database.json").write_text(json.dumps(output, sort_keys=True, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    finally:
        conn.close()


def export_fixture(workspace: Path, session_ids: list[str], destination: Path) -> None:
    workspace = workspace.resolve()
    if not workspace.is_dir():
        raise ValueError("workspace must be an existing directory")
    for session_id in session_ids:
        if not re.fullmatch(r"[A-Za-z0-9._-]+", session_id) or session_id in {".", ".."}:
            raise ValueError(f"invalid session id: {session_id!r}")
    destination_input = destination.absolute()
    for component in [destination_input, *destination_input.parents]:
        if component.is_symlink():
            raise ValueError("output path must not contain symlinks")
    destination = destination_input.resolve()
    if destination == workspace or destination in workspace.parents or workspace in destination.parents:
        raise ValueError("output must not be inside the source workspace")
    output_path = destination
    marker = output_path / ".blade-fixture"
    owned = marker.is_file() and not marker.is_symlink() and marker.read_text(encoding="utf-8") == "fixture exporter owns this directory\n"
    if output_path.exists() and (not output_path.is_dir() or (not owned and any(output_path.iterdir()))):
        raise ValueError("refusing to clean unrecognized output directory")
    parent = output_path.parent
    parent.mkdir(parents=True, exist_ok=True)
    staging = Path(tempfile.mkdtemp(prefix=f".{output_path.name}.", dir=parent))
    try:
        destination = staging
        existing_expected = output_path / "expected"
        files: list[dict[str, Any]] = []
        database = workspace / ".sessions.db"
        if database.is_symlink() or not database.resolve().is_relative_to(workspace):
            raise ValueError("database must be a regular file inside workspace")
        for session_id in session_ids:
            source = workspace / session_id / ".blade" / "history"
            for component in [workspace / session_id, workspace / session_id / ".blade", source]:
                if component.is_symlink():
                    raise ValueError(f"fixture source path contains symlink: {component}")
            snapshot_root = workspace / session_id / ".blade" / "file-snapshots"
            if snapshot_root.is_symlink():
                raise ValueError(f"fixture source path contains symlink: {snapshot_root}")
            if snapshot_root.is_dir() and any(snapshot_root.rglob("*")):
                raise ValueError(
                    f"file-snapshots checkpoint store is unsupported and must be exported explicitly: {snapshot_root}"
                )
            target = destination / "sessions" / session_id / ".blade" / "history"
            files.extend(_copy_tree(source, target, workspace, f"sessions/{session_id}/.blade/history/"))
            # Also support the legacy location while it is still readable.
            legacy_history = workspace / session_id / ".agent" / "session.jsonl"
            if legacy_history.is_file() or legacy_history.is_symlink():
                for component in [workspace / session_id, workspace / session_id / ".agent", legacy_history]:
                    if component.is_symlink():
                        raise ValueError(f"fixture source path contains symlink: {component}")
                files.extend(_copy_tree(legacy_history, destination / "sessions" / session_id / ".agent", workspace, f"sessions/{session_id}/.agent/"))
        _database_rows(workspace / ".sessions.db", set(session_ids), destination, workspace)
        database_file = destination / "database.json"
        database_payload = _loads_json(database_file.read_text(encoding="utf-8")) if database_file.exists() else {}
        canonical_ids = {row.get("id") for row in database_payload.get("sessions", [])}
        for session_id in session_ids:
            history_path = destination / "sessions" / session_id / ".blade" / "history" / "session.jsonl"
            legacy_path = destination / "sessions" / session_id / ".agent" / "session.jsonl"
            if not history_path.is_file() and not legacy_path.is_file() and session_id not in canonical_ids:
                raise ValueError(f"session has no history or canonical database row: {session_id}")
        (destination / "expected").mkdir(exist_ok=True)
        if existing_expected.is_symlink():
            raise ValueError("expected baseline directory must not be a symlink")
        if existing_expected.is_dir():
            for item in existing_expected.rglob("*"):
                if item.is_symlink():
                    raise ValueError(f"expected baseline must not contain symlink: {item}")
                if item.name != "README.md" and item.is_file():
                    target = destination / "expected" / item.relative_to(existing_expected)
                    target.parent.mkdir(parents=True, exist_ok=True)
                    raw = item.read_bytes()
                    try:
                        decoded = raw.decode("utf-8")
                        _loads_json(decoded)
                        target.write_text(redact(decoded, workspace=workspace, strict=True), encoding="utf-8")
                    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
                        raise ValueError(f"invalid expected baseline: {item}") from exc
        (destination / "expected" / "README.md").write_text(
            "请在隔离环境调用真实 Python projection/API 后，将 history、turns、messages、checkpoints、context-stats、sessions、search 响应写入此目录；导出器不会把原始 JSONL 冒充 endpoint baseline。\n",
            encoding="utf-8",
        )
        manifest = {"schema": 1, "sessions": sorted(session_ids), "files": sorted(files, key=lambda item: item["path"])}
        (destination / "manifest.json").write_text(json.dumps(manifest, sort_keys=True, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        (destination / ".blade-fixture").write_text("fixture exporter owns this directory\n", encoding="utf-8")
        backup: Path | None = None
        if output_path.exists():
            backup = Path(tempfile.mkdtemp(prefix=f".{output_path.name}.backup.", dir=parent))
            backup.rmdir()
            output_path.replace(backup)
        try:
            staging.replace(output_path)
        except Exception:
            if backup is not None and backup.exists() and not output_path.exists():
                backup.replace(output_path)
            raise
        if backup is not None:
            shutil.rmtree(backup)
    except Exception:
        shutil.rmtree(staging, ignore_errors=True)
        raise


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("workspace", type=Path)
    parser.add_argument("--session", action="append", required=True, dest="sessions")
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    export_fixture(args.workspace, args.sessions, args.output)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
