#!/usr/bin/env python3
"""Expose one legacy ``tools.py`` Skill as an MCP stdio server.

This file is installed read-only beside the Blade CLI. It intentionally depends
only on the MCP SDK bundled with mcp2cli and Python's standard library.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
from typing import Any
from urllib.error import HTTPError, URLError
from urllib.parse import quote
from urllib.request import Request, urlopen

import anyio
from mcp.server.lowlevel import Server
from mcp.server.stdio import stdio_server
from mcp.types import TextContent, Tool


def _api_request(path: str, body: dict[str, Any]) -> dict[str, Any]:
    base_url = os.environ.get("BLADE_API_URL", "").rstrip("/")
    token = os.environ.get("BLADE_API_TOKEN", "")
    if not base_url or not token:
        raise RuntimeError("BLADE_API_URL and BLADE_API_TOKEN are required")
    request = Request(
        f"{base_url}{path}",
        data=json.dumps(body, ensure_ascii=False).encode("utf-8"),
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json",
        },
        method="POST",
    )
    try:
        with urlopen(request, timeout=600) as response:  # noqa: S310 - trusted Blade URL
            payload = json.loads(response.read().decode("utf-8"))
    except HTTPError as exc:
        detail = exc.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"Blade Skill API returned HTTP {exc.code}: {detail}") from exc
    except URLError as exc:
        raise RuntimeError(f"Blade Skill API is unavailable: {exc.reason}") from exc
    if not isinstance(payload, dict):
        raise RuntimeError("Blade Skill API returned an invalid response")
    return payload


def _session_path(action: str) -> str:
    session_id = os.environ.get("BLADE_SESSION_ID", "")
    if not session_id:
        raise RuntimeError("BLADE_SESSION_ID is required")
    return f"/api/sessions/{quote(session_id, safe='')}/{action}"


def create_server(skill_id: str) -> Server:
    server = Server(name=f"blade-legacy-skill-{skill_id}", version="1")

    @server.list_tools()
    async def list_tools() -> list[Tool]:
        payload = await asyncio.to_thread(
            _api_request,
            _session_path("skills:mcp-tools"),
            {"skill": skill_id},
        )
        tools = payload.get("tools", [])
        if not isinstance(tools, list):
            return []
        result: list[Tool] = []
        for item in tools:
            if not isinstance(item, dict) or not item.get("name"):
                continue
            schema = item.get("input_schema") or item.get("signature") or {}
            if not isinstance(schema, dict):
                schema = {"type": "object", "properties": {}}
            result.append(
                Tool(
                    name=str(item["name"]),
                    description=str(item.get("description") or ""),
                    inputSchema=schema,
                )
            )
        return result

    @server.call_tool(validate_input=True)
    async def call_tool(name: str, arguments: dict[str, Any]) -> Any:
        payload = await asyncio.to_thread(
            _api_request,
            _session_path("skills:run-tool"),
            {"skill": skill_id, "tool": name, "args": arguments},
        )
        if "result_file" in payload:
            return payload
        result = payload.get("result")
        if isinstance(result, dict):
            return result
        if isinstance(result, list):
            return {"result": result}
        return [
            TextContent(
                type="text",
                text=result if isinstance(result, str) else json.dumps(result),
            )
        ]

    return server


async def _run(skill_id: str) -> None:
    server = create_server(skill_id)
    async with stdio_server() as (read_stream, write_stream):
        await server.run(
            read_stream,
            write_stream,
            server.create_initialization_options(),
        )


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--skill", required=True)
    args = parser.parse_args()
    anyio.run(_run, args.skill)


if __name__ == "__main__":
    main()
