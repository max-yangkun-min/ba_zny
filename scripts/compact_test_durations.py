"""Normalize pytest-split durations after a serial timing run.

Refresh the baseline with:

    uv run pytest -q -n 0 --store-durations --clean-durations
    uv run python scripts/compact_test_durations.py
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path

DEFAULT_PATH = Path(".test_durations")
MIN_DURATION_SECONDS = 0.05
MAX_NODE_ID_LENGTH = 1_000


def normalize_durations(raw: object) -> dict[str, float]:
    if not isinstance(raw, dict):
        raise ValueError("test durations must be a JSON object")

    normalized: dict[str, float] = {}
    for node_id, duration in raw.items():
        if not isinstance(node_id, str) or not isinstance(duration, (int, float)):
            raise ValueError("test duration entries must map string node IDs to numbers")
        if duration < 0:
            raise ValueError(f"negative duration for {node_id}")
        if len(node_id) > MAX_NODE_ID_LENGTH:
            raise ValueError(
                f"test node ID exceeds {MAX_NODE_ID_LENGTH} characters; "
                f"add a short explicit parametrization id: {node_id[:120]}..."
            )
        if duration >= MIN_DURATION_SECONDS:
            normalized[node_id] = round(float(duration), 6)
    return dict(sorted(normalized.items()))


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--path", type=Path, default=DEFAULT_PATH)
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()

    raw_text = args.path.read_text(encoding="utf-8")
    normalized = normalize_durations(json.loads(raw_text))
    normalized_text = json.dumps(normalized, ensure_ascii=False, indent=2) + "\n"

    if args.check:
        if raw_text != normalized_text:
            raise SystemExit(
                f"{args.path} is not normalized; run "
                "`uv run python scripts/compact_test_durations.py`"
            )
        return 0

    args.path.write_text(normalized_text, encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
