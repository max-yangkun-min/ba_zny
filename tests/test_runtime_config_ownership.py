"""Selected BA/runner deployment settings preserve their current boundaries."""

from pathlib import Path
import os
from types import SimpleNamespace

import httpx
import pytest
from dotenv import load_dotenv

from blade_agent.server import app as app_module
from blade_agent.server import runner_client, runner_lifecycle


@pytest.mark.parametrize(
    "process,dotenv,relative",
    [
        (None, "", "workspace"),
        ("", "", "workspace"),
        (None, "from-dotenv", "from-dotenv"),
        ("", "from-dotenv", "workspace"),
        ("from-process", "from-dotenv", "from-process"),
        ("  ", "from-dotenv", "  "),
    ],
    ids=["unset", "empty", "dotenv", "empty-blocks-dotenv", "explicit", "whitespace"],
)
def test_python_workspace_process_dotenv_precedence(
    tmp_path: Path, monkeypatch, process: str | None, dotenv: str, relative: str,
) -> None:
    monkeypatch.setattr(app_module, "_resolve_repo_root", lambda: tmp_path)
    nested = tmp_path / "nested"
    nested.mkdir()
    monkeypatch.chdir(nested)
    monkeypatch.setenv("WORKSPACE_PATH", "")
    if process is None:
        monkeypatch.delenv("WORKSPACE_PATH")
    else:
        monkeypatch.setenv("WORKSPACE_PATH", process)
    env_file = tmp_path / ".env"
    env_file.write_text(f"WORKSPACE_PATH={dotenv}\n", encoding="utf-8")
    # Use the same dotenv entry point/options as the existing Python settings.
    load_dotenv(env_file)
    resolved = app_module._resolve_repo_relative_path(
        os.environ.get("WORKSPACE_PATH"), default_relative="workspace",
    )
    assert resolved == tmp_path / relative


@pytest.mark.parametrize("configured", ["absolute", "tilde"])
def test_python_workspace_expands_existing_path_forms(tmp_path, monkeypatch, configured):
    monkeypatch.setattr(app_module, "_resolve_repo_root", lambda: tmp_path / "repo")
    monkeypatch.setenv("HOME", str(tmp_path))
    raw = str(tmp_path / "workspace") if configured == "absolute" else "~/workspace"
    assert app_module._resolve_repo_relative_path(raw, default_relative="workspace") == tmp_path / "workspace"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "base,expected",
    [
        (None, "http://127.0.0.1:18021/api/internal/runner/"),
        ("", "/api/internal/runner/"),
        ("http://go.invalid:19021/", "http://go.invalid:19021/api/internal/runner/"),
    ],
    ids=["default", "empty-is-explicit", "explicit"],
)
async def test_python_to_go_transport_url_is_constructor_owned(base, expected):
    # Construction and cleanup only; no request or network connection is made.
    client = runner_client.RunnerInternalClient() if base is None else runner_client.RunnerInternalClient(base)
    try:
        assert client.base_url == expected
        assert client._client.trust_env is False
    finally:
        await client.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("port", [None, "", "18027"], ids=["unset", "empty", "explicit"])
async def test_python_readiness_internal_port_unset_empty_explicit(monkeypatch, port):
    monkeypatch.delenv("BLADE_AGENT_INTERNAL_PORT", raising=False)
    if port is not None:
        monkeypatch.setenv("BLADE_AGENT_INTERNAL_PORT", port)
    urls = []

    def reply(request):
        urls.append(str(request.url))
        return httpx.Response(200)

    def factory():
        return httpx.AsyncClient(transport=httpx.MockTransport(reply), trust_env=False)

    monkeypatch.setattr(runner_lifecycle, "internal_async_client", factory)
    owner = runner_lifecycle.RunnerLifecycle(SimpleNamespace())
    if port == "":
        with pytest.raises(ValueError):
            await owner._wait_python_ready()
        assert urls == []
    else:
        await owner._wait_python_ready()
        assert urls == [f"http://127.0.0.1:{port or '18020'}/healthz"]
