import json
from pathlib import Path

import pytest

from scripts.export_go_fixtures import export_fixture, redact


def test_redact_nested_secrets_and_workspace(tmp_path: Path) -> None:
    result = redact({"user_id": "u", "token": "secret", "nested": [str(tmp_path / "x")]}, workspace=tmp_path)
    assert result == {"user_id": "<user>", "token": "<redacted>", "nested": ["<workspace>/x"]}
    assert redact("OPENAI_API_KEY=sk-live password=hunter2", workspace=tmp_path) == "OPENAI_API_KEY=<redacted> password=<redacted>"
    assert "<redacted>" in redact("X-API-Key: sk-live", workspace=tmp_path)
    assert redact({"assignee_user_id": "u"}, workspace=tmp_path) == {"assignee_user_id": "<user>"}
    assert redact({"prompt_tokens": 3, "token": "secret"}, workspace=tmp_path) == {"prompt_tokens": 3, "token": "<redacted>"}
    assert redact({"tokens_before": 7, "tokens_after": 5, "token_diff": 2, "first_token_delivery_ms": 12}, workspace=tmp_path) == {
        "tokens_before": 7,
        "tokens_after": 5,
        "token_diff": 2,
        "first_token_delivery_ms": 12,
    }
    assert "<redacted>" in redact("Authorization: Basic dXNlcjpwYXNz", workspace=tmp_path)
    assert "<redacted>" in redact('credentials: {"api_key":"secret"}', workspace=tmp_path)
    cleaned = redact('before {"api_key":"secret"} between {"ok":true}', workspace=tmp_path)
    assert "secret" not in cleaned and '"ok": true' in cleaned
    assert redact({"refresh_tokens": ["secret"], "tokens_before": 3}, workspace=tmp_path)["refresh_tokens"] == "<redacted>"
    assert redact({"prompt_tokens": "secret"}, workspace=tmp_path) == {"prompt_tokens": "<redacted>"}
    assert redact({"DB_PASSWD": "hunter2"}, workspace=tmp_path) == {"DB_PASSWD": "<redacted>"}
    assert "hunter2" not in redact("DB_PASSWD=hunter2", workspace=tmp_path)
    assert "hunter2" not in redact({"private_key": "hunter2", "access_key": "hunter2", "dsn": "AccountKey=hunter2"}, workspace=tmp_path).values()
    assert redact({"created_by": "sandbox"}, workspace=tmp_path) == {"created_by": "sandbox"}


def test_redact_structured_text_and_standalone_secrets(tmp_path: Path) -> None:
    structured = redact('{"content":"password: hunter2"}', workspace=tmp_path)
    assert json.loads(structured) == {"content": "password:<redacted>"}

    private_key = "-----BEGIN PRIVATE KEY-----\nYWJjZA==\n-----END PRIVATE KEY-----"
    provider_token = "sk-proj-abcdefghijklmnopqrstuvwxyz012345"
    result = redact({"key": private_key, "log": f"provider returned {provider_token}"}, workspace=tmp_path)
    assert "BEGIN PRIVATE KEY" not in result["key"]
    assert provider_token not in result["log"]
    url = redact("DATABASE_URL=postgresql://alice:supersecret@db.internal/app", workspace=tmp_path)
    assert "supersecret" not in url and "<redacted>@db.internal" in url
    assert "hunter2" not in redact('password="hunter2" API_KEY=\'secret\' X-API-Key: "secret value"', workspace=tmp_path)
    multiline = redact('password="line1\nline2"', workspace=tmp_path)
    assert "line1" not in multiline and "line2" not in multiline
    assert redact('my password is hunter2', workspace=tmp_path) == "<redacted>"
    escaped = redact('password="abc\\"supersecret"', workspace=tmp_path)
    assert "supersecret" not in escaped
    assert redact("unlabeled-service-key-0123456789abcdef", workspace=tmp_path, strict=True) == "<redacted>"
    preserved = redact({"kind": "message", "role": "user", "content": "unlabeled-service-key-0123456789abcdef"}, workspace=tmp_path, strict=True)
    assert preserved["kind"] == "message" and preserved["role"] == "user"
    assert preserved["content"] == "<redacted>"
    assert redact('Contact alice@example.com; key=unlabeled-service-key-0123456789abcdef', workspace=tmp_path, strict=True) == "<redacted>"
    keyed = redact('{"sk-proj-abcdefghijklmnopqrstuvwxyz012345":"opaque"}', workspace=tmp_path, strict=True)
    assert "sk-proj-abcdefghijklmnopqrstuvwxyz012345" not in keyed
    context = redact({"data": {"contribution_name": "ctx", "revision": 2}}, workspace=tmp_path, strict=True)
    assert context == {"data": {"contribution_name": "ctx", "revision": 2}}
    assert redact({"kind": "message", "content": "4111111111111111"}, workspace=tmp_path, strict=True)["content"] == "<redacted>"
    control = redact({"kind": "mode_change", "data": {"from": "standard", "to": "plan", "trigger": "forced_retry", "summary_range": {"start_entry_id": "a", "end_entry_id": "b"}}}, workspace=tmp_path, strict=True)
    assert control["data"]["from"] == "standard" and control["data"]["to"] == "plan"
    assert control["data"]["trigger"] == "forced_retry"
    assert control["data"]["summary_range"]["start_entry_id"] == "a"
    timed = redact({"created_at": "2026-09-04T00:00:00Z", "updated_at": "2026-09-04T00:01:02.123+08:00", "timestamp": "not-a-time"}, workspace=tmp_path, strict=True)
    assert timed["created_at"] == "2026-09-04T00:00:00Z"
    assert timed["updated_at"] == "2026-09-04T00:01:02.123+08:00"
    assert timed["timestamp"] == "<redacted>"
    assert "alice@example.com" not in redact("Contact alice@example.com for details", workspace=tmp_path)
    nested = redact('prefix {"password":{"value":"hunter2"}} suffix', workspace=tmp_path)
    assert "hunter2" not in nested and '"password"' in nested


def test_redact_preserves_json_number_lexemes(tmp_path: Path) -> None:
    result = redact('{"exp":1e+00,"zero":-0,"decimal":1.2300}', workspace=tmp_path)
    assert '"decimal": 1.2300' in result
    assert '"exp": 1e+00' in result
    assert '"zero": -0' in result


def test_redact_number_placeholder_cannot_change_user_string(tmp_path: Path) -> None:
    result = redact('{"n":1,"s":"__RAW_JSON_NUMBER_0__"}', workspace=tmp_path)
    assert '"n": 1' in result
    assert '"s": "__RAW_JSON_NUMBER_0__"' in result


def test_redact_top_level_json_string_remains_valid(tmp_path: Path) -> None:
    result = redact('"password: \\"hunter2\\""', workspace=tmp_path)
    assert json.loads(result) == 'password:"<redacted>"'


def test_redact_preserves_first_token_ms_from_json(tmp_path: Path) -> None:
    result = redact('{"prompt_tokens":3,"tokens_after":5,"first_token_ms":12}', workspace=tmp_path)
    assert '"prompt_tokens": 3' in result
    assert '"tokens_after": 5' in result
    assert '"first_token_ms": 12' in result
    assert '"tokens_used": 9' in redact('{"tokens_used":9}', workspace=tmp_path)
    config = redact('{"max_tokens":100,"max_completion_tokens":200,"max_tokens_field":300}', workspace=tmp_path)
    assert '"max_tokens": 100' in config
    assert '"max_completion_tokens": 200' in config
    assert '"max_tokens_field": 300' in config
    assert '"max_tokens_field": "max_completion_tokens"' in redact('{"max_tokens_field":"max_completion_tokens"}', workspace=tmp_path)
    assert "alice" not in redact('Authorization: Digest username="alice", nonce="n", response="r"', workspace=tmp_path)


def test_export_rejects_nonstandard_json_constants(tmp_path: Path) -> None:
    history = tmp_path / "s1" / ".blade" / "history"
    history.mkdir(parents=True)
    (history / "session.jsonl").write_text('{"value":NaN}\n', encoding="utf-8")
    with pytest.raises(ValueError, match="non-standard|malformed"):
        export_fixture(tmp_path, ["s1"], tmp_path.parent / "out-constant")


def test_export_is_idempotent_and_copies_externalized_files(tmp_path: Path) -> None:
    history = tmp_path / "s1" / ".blade" / "history"
    (history / "tool-results").mkdir(parents=True)
    (history / "subagents").mkdir()
    (history / "checkpoints" / "manifests").mkdir(parents=True)
    (history / "checkpoints" / "blobs").mkdir()
    (history / "session.jsonl").write_text('{"kind":"message","token":"hidden"}\n', encoding="utf-8")
    (history / "tool-results" / "result.txt").write_text('{"api_key":"secret"}', encoding="utf-8")
    first, second = tmp_path.parent / "out1", tmp_path.parent / "out2"
    export_fixture(tmp_path, ["s1"], first)
    export_fixture(tmp_path, ["s1"], second)
    assert (first / "manifest.json").read_bytes() == (second / "manifest.json").read_bytes()
    exported_history = (first / "sessions/s1/.blade/history/session.jsonl").read_text()
    assert '"token":"hidden"' not in exported_history
    assert '"api_key": "secret"' not in (first / "sessions/s1/.blade/history/tool-results/result.txt").read_text()


def test_txt_json_and_control_fields_use_schema_aware_strict_redaction(tmp_path: Path) -> None:
    history = tmp_path / "s1" / ".blade" / "history"
    (history / "tool-results").mkdir(parents=True)
    (history / "session.jsonl").write_text(
        '{"kind":"message","parent_id":"p1","target_id":"t1","source":{"key":"ctx","form":"diff","action":"removed"},"content":"secret"}\n',
        encoding="utf-8",
    )
    (history / "tool-results" / "result.txt").write_text(
        '{"name":"sk-proj-abcdefghijklmnopqrstuvwxyz012345","value":"opaque"}',
        encoding="utf-8",
    )
    output = tmp_path.parent / "out-schema"
    export_fixture(tmp_path, ["s1"], output)
    exported = (output / "sessions/s1/.blade/history/session.jsonl").read_text()
    assert '"kind": "message"' in exported
    assert '"parent_id": "p1"' in exported and '"target_id": "t1"' in exported
    assert '"key": "ctx"' in exported and '"form": "diff"' in exported and '"action": "removed"' in exported
    result = (output / "sessions/s1/.blade/history/tool-results/result.txt").read_text()
    assert "sk-proj-abcdefghijklmnopqrstuvwxyz012345" not in result
    assert '"name": "<redacted-provider-token>"' in result


def test_export_rejects_symlink_and_invalid_session(tmp_path: Path) -> None:
    source = tmp_path / "s1" / ".blade" / "history"
    source.mkdir(parents=True)
    (source / "session.jsonl").symlink_to(Path("/etc/passwd"))
    with pytest.raises(ValueError, match="symlink"):
        export_fixture(tmp_path, ["s1"], tmp_path.parent / "out")
    with pytest.raises(ValueError, match="invalid session"):
        export_fixture(tmp_path, ["../escape"], tmp_path.parent / "out2")
    with pytest.raises(ValueError, match="invalid session"):
        export_fixture(tmp_path, [".."], tmp_path.parent / "out3")


def test_export_rejects_history_root_symlink_and_malformed_json(tmp_path: Path) -> None:
    real = tmp_path / "outside"
    real.mkdir()
    (tmp_path / "s1" / ".blade").mkdir(parents=True)
    (tmp_path / "s1" / ".blade" / "history").symlink_to(real, target_is_directory=True)
    with pytest.raises(ValueError, match="symlink"):
        export_fixture(tmp_path, ["s1"], tmp_path.parent / "out4")
    (tmp_path / "s1" / ".blade" / "history").unlink()
    history = tmp_path / "s1" / ".blade" / "history"
    history.mkdir()
    (history / "session.jsonl").write_text("{}\n", encoding="utf-8")
    (history / "tool.json").write_text('{"api_key":', encoding="utf-8")
    with pytest.raises(ValueError, match="malformed"):
        export_fixture(tmp_path, ["s1"], tmp_path.parent / "out5")


def test_export_rejects_output_ancestor_and_redacts_json_column(tmp_path: Path) -> None:
    history = tmp_path / "s1" / ".blade" / "history"
    history.mkdir(parents=True)
    (history / "session.jsonl").write_text("{}\n", encoding="utf-8")
    with pytest.raises(ValueError, match="output"):
        export_fixture(tmp_path, ["s1"], tmp_path.parent)


def test_export_rejects_symlink_output_and_database_and_redacts_json_txt(tmp_path: Path) -> None:
    history = tmp_path / "s1" / ".blade" / "history"
    history.mkdir(parents=True)
    (history / "session.jsonl").write_text("{}\n", encoding="utf-8")
    (history / "result.txt").write_text('{"api_key":"secret"}', encoding="utf-8")
    outside = tmp_path.parent / "outside-fixture"
    outside.mkdir(exist_ok=True)
    output = tmp_path.parent / "symlink-fixture"
    output.symlink_to(outside, target_is_directory=True)
    with pytest.raises(ValueError, match="symlink"):
        export_fixture(tmp_path, ["s1"], output)
    output.unlink()
    db = tmp_path.parent / "external.db"
    db.touch()
    (tmp_path / ".sessions.db").symlink_to(db)
    with pytest.raises(ValueError, match="database"):
        export_fixture(tmp_path, ["s1"], tmp_path.parent / "out6")


def test_export_refuses_unknown_nonempty_output(tmp_path: Path) -> None:
    history = tmp_path / "s1" / ".blade" / "history"
    history.mkdir(parents=True)
    (history / "session.jsonl").write_text("{}\n", encoding="utf-8")
    output = tmp_path.parent / "out-unknown"
    output.mkdir()
    (output / "important.txt").write_text("keep", encoding="utf-8")
    with pytest.raises(ValueError, match="unrecognized"):
        export_fixture(tmp_path, ["s1"], output)


def test_refresh_redacts_existing_expected(tmp_path: Path) -> None:
    history = tmp_path / "s1" / ".blade" / "history"
    history.mkdir(parents=True)
    (history / "session.jsonl").write_text("{}\n", encoding="utf-8")
    output = tmp_path.parent / "out-expected"
    export_fixture(tmp_path, ["s1"], output)
    (output / "expected" / "history.json").write_text('{"api_key":"secret"}\n', encoding="utf-8")
    export_fixture(tmp_path, ["s1"], output)
    assert "secret" not in (output / "expected" / "history.json").read_text()


def test_refresh_preserves_nested_expected_and_txt_log(tmp_path: Path) -> None:
    history = tmp_path / "s1" / ".blade" / "history"
    (history / "tool-results").mkdir(parents=True)
    (history / "session.jsonl").write_text("{}\n", encoding="utf-8")
    (history / "tool-results" / "log.txt").write_text("[INFO] ordinary log", encoding="utf-8")
    output = tmp_path.parent / "out-nested"
    export_fixture(tmp_path, ["s1"], output)
    nested = output / "expected" / "s1" / "history.json"
    nested.parent.mkdir(parents=True)
    nested.write_text('{"api_key":"secret"}\n', encoding="utf-8")
    export_fixture(tmp_path, ["s1"], output)
    assert "secret" not in nested.read_text()


def test_refresh_rejects_expected_symlink_and_preserves_numeric_spelling(tmp_path: Path) -> None:
    history = tmp_path / "s1" / ".blade" / "history"
    history.mkdir(parents=True)
    (history / "session.jsonl").write_text("{}\n", encoding="utf-8")
    output = tmp_path.parent / "out-baseline-link"
    export_fixture(tmp_path, ["s1"], output)
    expected_link = output / "expected-link.json"
    expected_link.write_text('{"n":1e+00,"api_key":"secret"}\n', encoding="utf-8")
    (output / "expected" / "nested.json").symlink_to(expected_link)
    with pytest.raises(ValueError, match="symlink"):
        export_fixture(tmp_path, ["s1"], output)
    (output / "expected" / "nested.json").unlink()
    expected_link.unlink()


def test_export_refuses_symlink_marker(tmp_path: Path) -> None:
    history = tmp_path / "s1" / ".blade" / "history"
    history.mkdir(parents=True)
    (history / "session.jsonl").write_text("{}\n", encoding="utf-8")
    output = tmp_path.parent / "out-marker-link"
    output.mkdir()
    marker_target = output / "target"
    marker_target.write_text("fixture exporter owns this directory\n")
    (output / ".blade-fixture").symlink_to(marker_target)
    with pytest.raises(ValueError, match="unrecognized"):
        export_fixture(tmp_path, ["s1"], output)


def test_export_rejects_symlinked_output_ancestor(tmp_path: Path) -> None:
    history = tmp_path / "s1" / ".blade" / "history"
    history.mkdir(parents=True)
    (history / "session.jsonl").write_text("{}\n", encoding="utf-8")
    link = tmp_path.parent / "fixture-link"
    link.symlink_to(tmp_path.parent, target_is_directory=True)
    with pytest.raises(ValueError, match="symlink"):
        export_fixture(tmp_path, ["s1"], link / "out")


def test_export_rejects_non_utf8_structured_and_missing_session(tmp_path: Path) -> None:
    history = tmp_path / "s1" / ".blade" / "history"
    history.mkdir(parents=True)
    (history / "session.jsonl").write_text("{}\n", encoding="utf-8")
    (history / "bad.json").write_bytes(b'{"api_key":"secret"}\xff')
    with pytest.raises(ValueError, match="UTF-8"):
        export_fixture(tmp_path, ["s1"], tmp_path.parent / "out-utf8")
    (history / "bad.json").unlink()
    with pytest.raises(ValueError, match="no history"):
        export_fixture(tmp_path, ["missing"], tmp_path.parent / "out-none")


def test_export_rejects_checkpoint_blobs(tmp_path: Path) -> None:
    history = tmp_path / "s1" / ".blade" / "history"
    blob_dir = history / "checkpoints" / "blobs"
    blob_dir.mkdir(parents=True)
    (history / "session.jsonl").write_text("{}\n", encoding="utf-8")
    (blob_dir / "abc").write_bytes(b"API_KEY=secret")
    with pytest.raises(ValueError, match="checkpoint blob"):
        export_fixture(tmp_path, ["s1"], tmp_path.parent / "out-blob")


def test_export_rejects_unexported_file_snapshot_store(tmp_path: Path) -> None:
    history = tmp_path / "s1" / ".blade" / "history"
    history.mkdir(parents=True)
    (history / "session.jsonl").write_text("{}\n", encoding="utf-8")
    snapshots = tmp_path / "s1" / ".blade" / "file-snapshots"
    snapshots.mkdir()
    (snapshots / "manifest.json").write_text("{}", encoding="utf-8")
    with pytest.raises(ValueError, match="file-snapshots"):
        export_fixture(tmp_path, ["s1"], tmp_path.parent / "out-snapshots")


def test_reserved_artifact_names_are_relative_to_history(tmp_path: Path) -> None:
    history = tmp_path / "s1" / ".blade" / "history"
    history.mkdir(parents=True)
    (history / "session.jsonl").write_text("{}\n", encoding="utf-8")
    output = tmp_path.parent / "out-relative"
    export_fixture(tmp_path, ["s1"], output)
    assert (output / "sessions/s1/.blade/history/session.jsonl").exists()


def test_export_rejects_opaque_tool_result(tmp_path: Path) -> None:
    tool_dir = tmp_path / "s1" / ".blade" / "history" / "tool-results"
    tool_dir.mkdir(parents=True)
    (tool_dir.parent / "session.jsonl").write_text("{}\n", encoding="utf-8")
    (tool_dir / "result.bin").write_bytes(b"secret")
    with pytest.raises(ValueError, match="opaque tool result"):
        export_fixture(tmp_path, ["s1"], tmp_path.parent / "out-tool")


def test_legacy_agent_exports_only_history(tmp_path: Path) -> None:
    legacy = tmp_path / "s1" / ".agent"
    legacy.mkdir(parents=True)
    (legacy / "session.jsonl").write_text("{}\n", encoding="utf-8")
    (legacy / "credentials.txt").write_text("password=hunter2", encoding="utf-8")
    output = tmp_path.parent / "out-legacy"
    export_fixture(tmp_path, ["s1"], output)
    assert (output / "sessions/s1/.agent/session.jsonl").exists()
    assert not (output / "sessions/s1/.agent/credentials.txt").exists()
    manifest = json.loads((output / "manifest.json").read_text())
    assert all((output / entry["path"]).is_file() for entry in manifest["files"])


def test_failed_export_preserves_owned_output(tmp_path: Path) -> None:
    history = tmp_path / "s1" / ".blade" / "history"
    history.mkdir(parents=True)
    (history / "session.jsonl").write_text("{\n", encoding="utf-8")
    output = tmp_path.parent / "owned-output"
    output.mkdir()
    (output / ".blade-fixture").write_text("fixture exporter owns this directory\n")
    (output / "keep.txt").write_text("known-good")
    with pytest.raises(ValueError):
        export_fixture(tmp_path, ["s1"], output)
    assert (output / "keep.txt").read_text() == "known-good"


def test_later_session_path_failure_cleans_staging(tmp_path: Path) -> None:
    first_history = tmp_path / "s1" / ".blade" / "history"
    first_history.mkdir(parents=True)
    (first_history / "session.jsonl").write_text("{}\n", encoding="utf-8")
    (tmp_path / "real-session").mkdir()
    (tmp_path / "s2").symlink_to(tmp_path / "real-session", target_is_directory=True)
    output = tmp_path.parent / f"{tmp_path.name}-staging-output"

    with pytest.raises(ValueError, match="symlink"):
        export_fixture(tmp_path, ["s1", "s2"], output)

    assert not output.exists()
    assert not list(output.parent.glob(f".{output.name}.*"))


def test_export_rejects_missing_workspace(tmp_path: Path) -> None:
    with pytest.raises(ValueError, match="workspace"):
        export_fixture(tmp_path / "missing", ["s1"], tmp_path / "out-missing")
