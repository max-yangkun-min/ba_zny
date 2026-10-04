"""Verify that CI shards and serial exceptions exactly cover pytest collection."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest

SHARD_COUNT = 6
SERIAL_NODE_ID = (
    "tests/test_server_frontend.py::"
    "test_create_app_resolves_default_paths_from_repo_root"
)
_COLLECTION_OUTPUT_ENV = "BLADE_TEST_COLLECTION_OUTPUT"


def pytest_collection_finish(session: pytest.Session) -> None:
    """Write exact node IDs when this module is loaded as a subprocess plugin."""
    output_path = os.environ.get(_COLLECTION_OUTPUT_ENV)
    if output_path:
        Path(output_path).write_text(
            json.dumps([item.nodeid for item in session.items]),
            encoding="utf-8",
        )


def _collect(output_path: Path, *pytest_args: str) -> list[str]:
    env = os.environ.copy()
    env[_COLLECTION_OUTPUT_ENV] = str(output_path)
    command = [
        sys.executable,
        "-m",
        "pytest",
        "--collect-only",
        "-q",
        "-p",
        "scripts.check_test_shards",
        *pytest_args,
    ]
    result = subprocess.run(  # noqa: S603
        command,
        check=False,
        capture_output=True,
        text=True,
        env=env,
    )
    if result.returncode != 0:
        raise RuntimeError(
            f"pytest collection failed: {' '.join(command)}\n"
            f"{result.stdout}\n{result.stderr}"
        )
    return json.loads(output_path.read_text(encoding="utf-8"))


def _format_difference(difference: Counter[str]) -> str:
    values = list(difference.elements())
    preview = "\n".join(f"  - {node_id}" for node_id in values[:10])
    suffix = f"\n  ... and {len(values) - 10} more" if len(values) > 10 else ""
    return preview + suffix


def main() -> int:
    with tempfile.TemporaryDirectory(prefix="blade-test-shards-") as temp_dir:
        root = Path(temp_dir)
        # Match the CI runner's four CPUs instead of starting seven cold imports.
        with ThreadPoolExecutor(max_workers=4) as pool:
            expected_future = pool.submit(_collect, root / "all.json")
            shard_futures = [
                pool.submit(
                    _collect,
                    root / f"shard-{shard}.json",
                    "--splits",
                    str(SHARD_COUNT),
                    "--group",
                    str(shard),
                    "--splitting-algorithm",
                    "least_duration",
                    "--deselect",
                    SERIAL_NODE_ID,
                )
                for shard in range(1, SHARD_COUNT + 1)
            ]
            expected = Counter(expected_future.result())
            shards = [future.result() for future in shard_futures]
        assigned_node_ids = [node_id for shard in shards for node_id in shard]
        shard_counts = [len(shard) for shard in shards]

    assigned_node_ids.append(SERIAL_NODE_ID)
    assigned = Counter(assigned_node_ids)
    missing = expected - assigned
    extra = assigned - expected
    if missing or extra:
        details = []
        if missing:
            details.append("Missing or under-assigned tests:\n" + _format_difference(missing))
        if extra:
            details.append("Duplicate or unexpected tests:\n" + _format_difference(extra))
        raise SystemExit("Test shards are not an exact partition:\n" + "\n".join(details))

    print(
        f"Validated {sum(expected.values())} tests across {SHARD_COUNT} shards "
        f"{shard_counts} plus 1 serial test."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
