"""Rebuild a run's MCP catalog without discovery or worker-local caches."""
from __future__ import annotations

import asyncio
from typing import Any

from blade_agent.host.tool_host.session_mcp import load_session_mcp_tools_from_catalog

_SOURCE_POLICY = ("id", "exposure", "eager_tools")


def install_mcp_snapshot(
    registry: Any, manager: Any, session_id: str, tool_filter: Any,
    disable_tools: tuple[str, ...] | list[str],
    snapshot: dict[str, Any] | None, *, enabled: bool = True,
) -> dict[str, Any]:
    """Called from a worker thread. Only schemas and source policy are frozen.

    URLs and authentication remain in existing authoritative session storage.
    Every tool invocation rechecks credentials, including explicit revocation.
    """
    if snapshot is None and not enabled:
        return {"sources": [], "catalogs": {}}
    current = {source["id"]: source for source in manager.read_mcp_sources(session_id)}
    if not current and snapshot is None:
        return {"sources": [], "catalogs": {}}
    if snapshot is None:
        snapshot = {
            "sources": [{key: source[key] for key in _SOURCE_POLICY if key in source}
                        for source in current.values()],
            "catalogs": manager.read_mcp_catalog(session_id) if current else {},
            "allowed_tools": sorted(tool_filter.include_names) if tool_filter.include_names is not None else None,
            "excluded_tools": sorted(set(tool_filter.exclude_names) | set(disable_tools or ())),
        }
    policies = [{key: source[key] for key in _SOURCE_POLICY if key in source}
                for source in snapshot.get("sources", [])]
    # Never accept transport/auth fields from the caller's frozen metadata.
    sources = [{**current.get(source["id"], {}), **source} for source in policies]
    catalogs = {source["id"]: snapshot["catalogs"][source["id"]] for source in policies}

    async def credential_loader(source_id: str) -> tuple[str | None, bool]:
        sources = await asyncio.to_thread(manager.read_mcp_sources, session_id, include_credentials=True)
        source = next((item for item in sources if item["id"] == source_id), None)
        if source is None:
            return None, True
        return source.get("bearer_token"), bool(source.get("credential_revoked", False))

    excluded: set[str] = set(snapshot.get("excluded_tools", ()))
    allowed = snapshot.get("allowed_tools")
    load_session_mcp_tools_from_catalog(
        registry, sources, catalogs, credential_loader=credential_loader,
        allowed_tools=frozenset(allowed) if allowed is not None else None, excluded_tools=excluded,
    )
    return {"sources": policies, "catalogs": catalogs,
            "allowed_tools": allowed, "excluded_tools": sorted(excluded)}
