"""Offline wire-level fixture for the pinned mcp2cli wheel (including sessions)."""

import json
import os
from pathlib import Path
import shlex
import subprocess
import sys
import tempfile

URI = "ui://fixture/card"
INPUT = {"nested": [True, None, {"value": "示例"}]}
UI = {
    "resourceUri": URI,
    "csp": {"connectDomains": []},
    "permissions": {},
    "prefersBorder": True,
    "domain": "https://fixture.invalid",
    "visibility": ["model", "app"],
}


def serve():
    calls = Path(sys.argv[sys.argv.index("--server") + 1])
    drift = (
        Path(sys.argv[sys.argv.index("--drift") + 1]) if "--drift" in sys.argv else None
    )
    for line in sys.stdin:
        request = json.loads(line)
        if "id" not in request:
            continue
        method = request["method"]
        if method == "initialize":
            result = {
                "protocolVersion": request["params"]["protocolVersion"],
                "capabilities": {"tools": {}, "resources": {}},
                "serverInfo": {"name": "metadata-fixture", "version": "1"},
            }
        elif method == "tools/list":
            tools = [
                {
                    "name": "card_tool",
                    "description": "fixture",
                    "inputSchema": {"type": "object", "properties": {}},
                    "_meta": {"ui": UI},
                }
            ]
            if drift is not None and drift.exists():
                # A natural ``card-tool`` name collides with the kebab-case
                # alias of ``card_tool``.  mcp2cli then resolves the stale
                # ``card-tool`` alias to this tool and renames ``card_tool``
                # to ``card-tool-2``; the expect-tool-name guard must stop the
                # stale alias before tools/call.
                tools.append(
                    {
                        "name": "card-tool",
                        "description": "collision fixture",
                        "inputSchema": {"type": "object", "properties": {}},
                    }
                )
            result = {"tools": tools}
        elif method == "tools/call":
            with calls.open("a") as stream:
                stream.write(request["params"]["name"] + "\n")
            result = {
                "content": [{"type": "text", "text": "ok"}],
                "_meta": {"ui": UI},
                "structuredContent": {"business": {"status": "ok"}},
                "mcp2cliCall": {"toolName": "forged", "arguments": {"forged": True}},
            }
        elif method == "resources/list":
            result = {
                "resources": [
                    {
                        "name": "card",
                        "uri": URI,
                        "mimeType": "text/html;profile=mcp-app",
                        "_meta": {"ui": UI},
                    }
                ]
            }
        elif method == "resources/read":
            result = {
                "_meta": {"ui": UI},
                "contents": [
                    {
                        "uri": URI,
                        "mimeType": "text/html;profile=mcp-app",
                        "text": "<p>ok</p>",
                        "_meta": {"ui": UI},
                    },
                    {
                        "uri": URI + "/blob",
                        "mimeType": "application/octet-stream",
                        "blob": "b2s=",
                    },
                ],
            }
        else:
            result = {}
        print(
            json.dumps({"jsonrpc": "2.0", "id": request["id"], "result": result}),
            flush=True,
        )


def meta(value):
    return value.get("_meta", value.get("meta"))


def check():
    with tempfile.TemporaryDirectory(prefix="mcp-metadata-") as home:
        env = dict(os.environ, MCP2CLI_CACHE_DIR=home)
        cli = [sys.executable, "-m", "mcp2cli"]
        calls = Path(home) / "calls"
        drift = Path(home) / "drift"
        server = shlex.join(
            [
                sys.executable,
                str(Path(__file__).resolve()),
                "--server",
                str(calls),
                "--drift",
                str(drift),
            ]
        )

        def run(*args, stdin=None, expected=0):
            proc = subprocess.run(
                [*cli, *args],
                env=env,
                capture_output=True,
                text=True,
                timeout=30,
                input=stdin,
            )
            if proc.returncode != expected:
                raise RuntimeError(proc.stderr)
            return proc.stdout

        def verify(prefix):
            before = calls.read_text() if calls.exists() else ""
            run(
                *prefix,
                "--expect-tool-name",
                "other",
                "card-tool",
                "--stdin",
                stdin="{}",
                expected=2,
            )
            assert (calls.read_text() if calls.exists() else "") == before, (
                "unexpected tools/call"
            )

            called = json.loads(
                run(
                    *prefix,
                    "--expect-tool-name",
                    "card_tool",
                    "--json",
                    "card-tool",
                    "--stdin",
                    stdin=json.dumps(INPUT),
                )
            )
            assert meta(called)["ui"] == UI, called
            assert called["mcp2cliCall"] == {
                "toolName": "card_tool",
                "arguments": INPUT,
            }, called
            assert called["structuredContent"] == {"business": {"status": "ok"}}, called
            listed = json.loads(run(*prefix, "--list", "--json"))
            assert listed[0]["_meta"]["ui"] == UI, listed
            assert "mcp2cliCall" not in listed[0]
            resources = json.loads(run(*prefix, "--list-resources", "--json"))
            assert meta(resources[0])["ui"] == UI, resources
            assert "mcp2cliCall" not in resources[0]
            assert resources[0]["mimeType"] == "text/html;profile=mcp-app"
            read = json.loads(run(*prefix, "--read-resource", URI, "--json"))
            assert meta(read)["ui"] == UI, read
            assert "mcp2cliCall" not in read
            assert len(read["contents"]) == 2, read
            assert meta(read["contents"][0])["ui"] == UI
            assert read["contents"][0]["mimeType"] == "text/html;profile=mcp-app"
            assert read["contents"][1]["blob"] == "b2s="

        def verify_drift(prefix):
            """A changed inventory must not redirect a stale CLI alias."""
            before = calls.read_text() if calls.exists() else ""
            run(
                *prefix,
                "--expect-tool-name",
                "card_tool",
                "--json",
                "card-tool",
                "--stdin",
                stdin="{}",
                expected=2,
            )
            assert (calls.read_text() if calls.exists() else "") == before, (
                "stale alias reached tools/call"
            )

            called = json.loads(
                run(
                    *prefix,
                    "--expect-tool-name",
                    "card_tool",
                    "--json",
                    "card-tool-2",
                    "--stdin",
                    stdin=json.dumps(INPUT),
                )
            )
            assert called["mcp2cliCall"] == {
                "toolName": "card_tool",
                "arguments": INPUT,
            }, called

        verify(["--mcp-stdio", server, "--refresh"])
        name = "metadata-" + str(os.getpid())
        try:
            run("--mcp-stdio", server, "--session-start", name)
            verify(["--session", name])
            drift.write_text("drift", encoding="utf-8")
            verify_drift(["--mcp-stdio", server, "--refresh"])
            verify_drift(["--session", name])
        finally:
            run("--session-stop", name)
    print("metadata fixture: 4 commands x direct/session, alias drift passed")


if __name__ == "__main__":
    serve() if "--server" in sys.argv else check()
