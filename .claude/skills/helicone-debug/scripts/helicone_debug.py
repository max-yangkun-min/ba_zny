"""Helicone debug helper — fetch LLM request/response logs for debugging.

Usage:
    # By Helicone URL (auto-extracts request/session ID, detects EU/US)
    uv run python scripts/helicone_debug.py <session_id_or_url>  # 按 session 查询
    uv run python scripts/helicone_debug.py <url> --limit 5      # 限制条数
    uv run python scripts/helicone_debug.py --latest 3           # 最近 N 条
    uv run python scripts/helicone_debug.py <url> --raw          # 输出原始 JSON

Note: Helicone Free plan does not support POST /v1/request/query (returns empty).
This script uses GET /v1/request/{id} for single requests and
POST /v1/session/query for session listing.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlparse

import requests as http

# Find .env from cwd (project root), not from script location,
# because this script may live inside a skill directory.
ENV_PATH = Path.cwd() / ".env"

HELICONE_API_US = "https://api.helicone.ai/v1"
HELICONE_API_EU = "https://eu.api.helicone.ai/v1"
# Default to EU — change to HELICONE_API_US if your account is US-based
HELICONE_API_DEFAULT = HELICONE_API_EU


def load_env_file(path: Path) -> dict[str, str]:
    if not path.exists():
        return {}
    data: dict[str, str] = {}
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        data[key.strip()] = value.strip()
    return data


def get_api_key() -> str:
    import os

    key = os.environ.get("HELICONE_API_KEY") or load_env_file(ENV_PATH).get(
        "HELICONE_API_KEY", ""
    )
    if not key or key == "sk-helicone-":
        print("Error: HELICONE_API_KEY not configured in .env", file=sys.stderr)
        sys.exit(1)
    return key


def _headers(api_key: str) -> dict[str, str]:
    return {
        "Authorization": f"Bearer {api_key}",
        "Content-Type": "application/json",
    }


def parse_helicone_input(raw: str) -> tuple[str, str, str]:
    """Parse input into (type, id, api_base). Type is 'session' or 'request'."""
    parsed = urlparse(raw)
    if parsed.scheme in ("http", "https"):
        api_base = (
            HELICONE_API_EU if "eu." in (parsed.hostname or "") else HELICONE_API_US
        )

        query_params = parse_qs(parsed.query)
        request_id = query_params.get("requestId", [None])[0]

        path_parts = [p for p in parsed.path.split("/") if p]

        if request_id:
            return "request", request_id, api_base

        if "sessions" in path_parts:
            idx = path_parts.index("sessions")
            if idx + 1 < len(path_parts):
                return "session", path_parts[idx + 1], api_base
        if "requests" in path_parts:
            idx = path_parts.index("requests")
            if idx + 1 < len(path_parts):
                return "request", path_parts[idx + 1], api_base
        if path_parts:
            return "session", path_parts[-1], api_base

    return "session", raw, HELICONE_API_DEFAULT


# ---------------------------------------------------------------------------
# API calls
# ---------------------------------------------------------------------------


def get_request_by_id(
    api_key: str, request_id: str, *, base_url: str = HELICONE_API_DEFAULT
) -> dict[str, Any] | None:
    """GET /v1/request/{id} — works on Free plan."""
    resp = http.get(
        f"{base_url}/request/{request_id}",
        headers=_headers(api_key),
        timeout=30,
    )
    if resp.status_code == 404:
        return None
    resp.raise_for_status()
    return resp.json().get("data")


def get_request_ids_batch(
    api_key: str, request_ids: list[str], *, base_url: str = HELICONE_API_DEFAULT
) -> list[dict[str, Any]]:
    """POST /v1/request/query-ids — batch fetch by known IDs."""
    resp = http.post(
        f"{base_url}/request/query-ids",
        headers=_headers(api_key),
        json={"requestIds": request_ids},
        timeout=30,
    )
    resp.raise_for_status()
    return resp.json().get("data", [])


def query_sessions(
    api_key: str,
    *,
    search: str = "",
    limit: int = 5,
    base_url: str = HELICONE_API_DEFAULT,
) -> list[dict[str, Any]]:
    """POST /v1/session/query — list sessions."""
    # Use a wide time window (last 30 days)
    import time

    now_ms = int(time.time() * 1000)
    start_ms = now_ms - 30 * 24 * 60 * 60 * 1000

    resp = http.post(
        f"{base_url}/session/query",
        headers=_headers(api_key),
        json={
            "filter": "all",
            "search": search,
            "timeFilter": {
                "startTimeUnixMs": start_ms,
                "endTimeUnixMs": now_ms,
            },
            "timezoneDifference": 0,
            "offset": 0,
            "limit": limit,
        },
        timeout=30,
    )
    resp.raise_for_status()
    return resp.json().get("data", [])


def query_requests(
    api_key: str,
    *,
    session_id: str | None = None,
    limit: int = 10,
    base_url: str = HELICONE_API_DEFAULT,
) -> list[dict[str, Any]]:
    """POST /v1/request/query — may return empty on Free plan."""
    filt: Any = "all"
    if session_id:
        filt = {"properties": {"Helicone-Session-Id": {"equals": session_id}}}

    resp = http.post(
        f"{base_url}/request/query",
        headers=_headers(api_key),
        json={
            "filter": filt,
            "sort": {"created_at": "desc"},
            "offset": 0,
            "limit": limit,
        },
        timeout=30,
    )
    resp.raise_for_status()
    data = resp.json().get("data", [])
    data.reverse()
    return data


# ---------------------------------------------------------------------------
# Formatting
# ---------------------------------------------------------------------------


def format_session_summary(session: dict[str, Any]) -> str:
    lines = [
        f"  Session:   {session.get('session_id', 'N/A')}",
        f"  Name:      {session.get('session_name', 'N/A')}",
        f"  Created:   {session.get('created_at', 'N/A')}",
        f"  Requests:  {session.get('total_requests', '?')}",
        f"  Tokens:    prompt={session.get('prompt_tokens', '?')} completion={session.get('completion_tokens', '?')} total={session.get('total_tokens', '?')}",
        f"  Cost:      ${session.get('total_cost', 0):.6f}",
        f"  Latency:   {session.get('avg_latency', 0):.0f}ms avg",
    ]
    return "\n".join(lines)


def format_request(req: dict[str, Any], idx: int) -> str:
    lines: list[str] = []
    lines.append(f"\n{'=' * 60}")
    lines.append(f"Request #{idx + 1}")
    lines.append(f"{'=' * 60}")

    lines.append(f"  ID:        {req.get('request_id', 'N/A')}")
    lines.append(f"  Model:     {req.get('model') or req.get('request_model', 'N/A')}")
    lines.append(f"  Created:   {req.get('request_created_at', 'N/A')}")
    lines.append(f"  Latency:   {req.get('delay_ms', 'N/A')}ms")
    lines.append(f"  Status:    {req.get('response_status', 'N/A')}")
    lines.append(
        f"  Tokens:    prompt={req.get('prompt_tokens', '?')} completion={req.get('completion_tokens', '?')} total={req.get('total_tokens', '?')}"
    )
    lines.append(f"  Cost:      ${req.get('cost', 0) or 0:.6f}")

    props = req.get("request_properties") or req.get("properties") or {}
    session_path = props.get("Helicone-Session-Path", "")
    if session_path:
        lines.append(f"  Path:      {session_path}")

    # Request body
    req_body = req.get("request_body")
    if isinstance(req_body, str):
        try:
            req_body = json.loads(req_body)
        except (json.JSONDecodeError, TypeError):
            pass

    if isinstance(req_body, dict):
        lines.append("\n  --- Request Body ---")
        messages = req_body.get("messages", [])
        if messages:
            for msg in messages[-3:]:
                role = msg.get("role", "?")
                content = msg.get("content", "")
                if isinstance(content, list):
                    content = " ".join(
                        p.get("text", "") for p in content if isinstance(p, dict)
                    )
                preview = (
                    content[:500] if isinstance(content, str) else str(content)[:500]
                )
                lines.append(f"  [{role}]: {preview}")
                if len(str(content)) > 500:
                    lines.append(f"  ... ({len(str(content))} chars total)")
            tools = req_body.get("tools", [])
            if tools:
                tool_names = [t.get("function", {}).get("name", "?") for t in tools]
                lines.append(f"  Tools: {', '.join(tool_names)}")

    # Response body
    resp_body = req.get("response_body")
    if isinstance(resp_body, str):
        try:
            resp_body = json.loads(resp_body)
        except (json.JSONDecodeError, TypeError):
            pass

    if isinstance(resp_body, dict):
        lines.append("\n  --- Response Body ---")
        choices = resp_body.get("choices", [])
        for choice in choices:
            msg = choice.get("message") or choice.get("delta", {})
            content = msg.get("content", "")
            reasoning = msg.get("reasoning", "")
            if reasoning:
                lines.append(f"  [reasoning]: {str(reasoning)[:500]}")
                if len(str(reasoning)) > 500:
                    lines.append(f"  ... ({len(str(reasoning))} chars total)")
            if content:
                lines.append(f"  [assistant]: {str(content)[:1000]}")
                if len(str(content)) > 1000:
                    lines.append(f"  ... ({len(str(content))} chars total)")
            tool_calls = msg.get("tool_calls", [])
            for tc in tool_calls:
                fn = tc.get("function", {})
                lines.append(
                    f"  [tool_call]: {fn.get('name', '?')}({str(fn.get('arguments', ''))[:200]})"
                )
        error = resp_body.get("error")
        if error:
            lines.append(f"  [ERROR]: {json.dumps(error, ensure_ascii=False)[:500]}")

    return "\n".join(lines)


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------


def main() -> None:
    parser = argparse.ArgumentParser(description="Helicone debug helper")
    parser.add_argument(
        "input", nargs="?", help="Session ID, request ID, or Helicone URL"
    )
    parser.add_argument(
        "--limit", type=int, default=10, help="Max requests to fetch (default: 10)"
    )
    parser.add_argument("--latest", type=int, help="Fetch N latest sessions")
    parser.add_argument(
        "--no-body", action="store_true", help="Skip fetching request/response bodies"
    )
    parser.add_argument(
        "--raw", action="store_true", help="Output raw JSON instead of formatted text"
    )
    args = parser.parse_args()

    if not args.input and not args.latest:
        parser.print_help()
        sys.exit(1)

    api_key = get_api_key()

    if args.latest:
        print(f"Fetching latest {args.latest} sessions...", file=sys.stderr)
        sessions = query_sessions(api_key, limit=args.latest)
        if not sessions:
            print("No sessions found.")
            sys.exit(0)
        if args.raw:
            print(json.dumps(sessions, indent=2, ensure_ascii=False))
        else:
            for i, s in enumerate(sessions):
                print(f"\n{'=' * 60}")
                print(f"Session #{i + 1}")
                print(f"{'=' * 60}")
                print(format_session_summary(s))
        sys.exit(0)

    query_type, query_id, api_base = parse_helicone_input(args.input)
    print(f"Querying {query_type}: {query_id} ({api_base})", file=sys.stderr)

    if query_type == "request":
        # Single request — use GET /v1/request/{id}
        req = get_request_by_id(api_key, query_id, base_url=api_base)
        if not req:
            print("Request not found.")
            sys.exit(1)
        if args.raw:
            print(json.dumps(req, indent=2, ensure_ascii=False))
        else:
            print(format_request(req, 0))
        sys.exit(0)

    # Session — first try request/query (works on Pro plan)
    data = query_requests(
        api_key, session_id=query_id, limit=args.limit, base_url=api_base
    )

    if not data:
        # Fallback: show session summary (Free plan)
        print(
            "request/query returned empty (Free plan limitation). Showing session summary.",
            file=sys.stderr,
        )
        sessions = query_sessions(api_key, search=query_id, limit=1, base_url=api_base)
        if sessions:
            print(f"\n{'=' * 60}")
            print("Session Summary")
            print(f"{'=' * 60}")
            print(format_session_summary(sessions[0]))
            print(
                "\nTip: Use a URL with ?requestId=xxx to view individual request details.",
                file=sys.stderr,
            )
        else:
            print("Session not found.")
        sys.exit(0)

    print(f"Found {len(data)} request(s)", file=sys.stderr)

    if args.raw:
        print(json.dumps(data, indent=2, ensure_ascii=False))
    else:
        for i, req in enumerate(data):
            print(format_request(req, i))


if __name__ == "__main__":
    main()
