from __future__ import annotations

import json

import pytest

from blade_agent_kit.client import BladeAgentClient


@pytest.mark.asyncio
async def test_upload_file_posts_multipart_with_remote_path(
    tmp_path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    source = tmp_path / "local.md"
    source.write_bytes(b"# Uploaded Title\n\nowner: SDK\n")
    client = BladeAgentClient("http://test", token="sk-blade-test")
    captured = {}

    async def fake_post_multipart(path: str, *, data: dict, files: list) -> dict:
        captured["path"] = path
        captured["data"] = data
        captured["files"] = files
        _field, file_info = files[0]
        _filename, file_obj, _content_type = file_info
        captured["content"] = file_obj.read()
        return {
            "uploaded": ["docs/uploaded.md"],
            "failed": [],
        }

    monkeypatch.setattr(client._rest, "post_multipart", fake_post_multipart)

    result = await client.upload_file(
        "session01",
        source,
        dir_path=".",
        remote_path="docs/uploaded.md",
    )

    assert captured["path"] == "/api/sessions/session01/upload/%2E"
    assert captured["data"] == {"paths": json.dumps(["docs/uploaded.md"])}
    assert captured["files"][0][0] == "files"
    assert captured["files"][0][1][0] == "local.md"
    assert captured["content"] == b"# Uploaded Title\n\nowner: SDK\n"
    assert result.uploaded == ["docs/uploaded.md"]
    assert result.failed == []


@pytest.mark.asyncio
async def test_upload_file_defaults_remote_path_to_local_filename(
    tmp_path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    source = tmp_path / "sample.txt"
    source.write_text("hello", encoding="utf-8")
    client = BladeAgentClient("http://test", token="sk-blade-test")
    captured = {}

    async def fake_post_multipart(path: str, *, data: dict, files: list) -> dict:
        captured["path"] = path
        captured["data"] = data
        captured["files"] = files
        return {
            "uploaded": ["sample.txt"],
            "failed": [],
        }

    monkeypatch.setattr(client._rest, "post_multipart", fake_post_multipart)

    result = await client.upload_file("session01", source)

    assert captured["path"] == "/api/sessions/session01/upload/%2E"
    assert captured["data"] == {}
    assert captured["files"][0][1][0] == "sample.txt"
    assert result.raw == {"uploaded": ["sample.txt"], "failed": []}


@pytest.mark.asyncio
async def test_attach_app_cli_posts_the_developers_own_command(
    tmp_path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    source = tmp_path / "library_cli.py"
    source.write_text("print('ok')", encoding="utf-8")
    client = BladeAgentClient("http://test", token="sk-blade-test")
    captured = {}

    async def fake_post_multipart(path: str, *, data: dict, files: list) -> dict:
        captured["path"] = path
        captured["data"] = data
        captured["files"] = files
        return {
            "command": "library",
            "runtime": "python",
            "digest": "sha256-test",
        }

    monkeypatch.setattr(client._rest, "post_multipart", fake_post_multipart)

    result = await client.attach_app_cli(
        "session01",
        command="library",
        runtime="python",
        source=source,
    )

    assert captured["path"] == "/api/sessions/session01/app-cli"
    assert captured["data"] == {"command": "library", "runtime": "python"}
    assert captured["files"][0][0] == "file"
    assert captured["files"][0][1][0] == "library_cli.py"
    assert result["command"] == "library"
