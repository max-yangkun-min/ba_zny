#!/usr/bin/env python3
"""Summarize a single layer's JSON access logs; accepts docker logs via stdin.

Example: docker logs --since 10m box-ba 2>&1 | python scripts/summarize_http_access.py --component python
Source fields are claims, not verified identity. IDs remain available for log correlation.
"""

from __future__ import annotations

import argparse
from collections import Counter
import fileinput
import json
import math


def summarize(lines, component):
    groups = {}
    fields = (
        "user_id",
        "source_claim",
        "client_claim",
        "method",
        "route",
        "peer_ip",
        "forwarded_for_claim",
        "key_id",
    )
    for line in lines:
        try:
            record = json.loads(line[line.index("{") :])
        except (ValueError, TypeError):
            continue
        if (
            not isinstance(record, dict)
            or record.get("event") != "http_access"
            or record.get("component") != component
        ):
            continue
        route = record.get("route")
        if not route or route == "unrouted":
            route = record.get("path", "")
        key = (
            record.get("user_id", ""),
            record.get("origin_claim")
            or record.get("referer_origin_claim")
            or record.get("forwarded_for_claim")
            or record.get("peer_ip", ""),
            record.get("client_claim", ""),
            record.get("method", ""),
            route,
            record.get("peer_ip", ""),
            record.get("forwarded_for_claim", ""),
            record.get("key_id", ""),
        )
        group = groups.setdefault(
            key,
            {
                "count": 0,
                "statuses": Counter(),
                "durations": [],
                "request_ids": [],
                "sessions": set(),
                "transport_count": 0,
                "first_seen": float(record.get("timestamp", 0)),
                "last_seen": float(record.get("timestamp", 0)),
                "has_drops": False,
            },
        )
        group["count"] += 1
        stamp = float(record.get("timestamp", 0))
        group["first_seen"] = min(group["first_seen"], stamp)
        group["last_seen"] = max(group["last_seen"], stamp)
        group["has_drops"] |= bool(record.get("dropped_total"))
        group["statuses"][str(record.get("status", "unknown"))] += 1
        group["transport_count"] += bool(record.get("transport"))
        if not record.get("transport"):
            duration = record.get(
                "duration_ms", float(record.get("duration_s", 0)) * 1000
            )
            group["durations"].append(float(duration))
        if len(group["request_ids"]) < 3:
            group["request_ids"].append(record.get("request_id", ""))
        if record.get("session_id"):
            group["sessions"].add(record["session_id"])
    result = []
    for key, group in sorted(groups.items(), key=lambda item: -item[1]["count"]):
        durations = sorted(group.pop("durations"))
        sessions = group.pop("sessions")
        result.append(
            dict(zip(fields, key))
            | group
            | {
                "session_count": len(sessions),
                "session_examples": sorted(sessions)[:3],
                "p95_ms": round(
                    durations[max(0, math.ceil(len(durations) * 0.95) - 1)], 3
                )
                if durations
                else None,
            }
        )
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("files", nargs="*", help="JSON logs, stdin when omitted")
    parser.add_argument(
        "--component",
        choices=("edge", "go", "python"),
        default="python",
        help="Select one layer to avoid double counting",
    )
    parser.add_argument("--top", type=int, default=20)
    args = parser.parse_args()
    with fileinput.input(files=args.files or ("-",)) as lines:
        result = summarize(lines, args.component)
    print(
        json.dumps(
            {
                "component": args.component,
                "requests": sum(row["count"] for row in result),
                "groups": result[: args.top],
            },
            ensure_ascii=False,
            indent=2,
        )
    )


if __name__ == "__main__":
    main()
