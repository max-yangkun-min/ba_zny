"""Isolated PA/runner/HTTP benchmark against a fixed local JSONL snapshot.

uv run python -m tests.benchmarks.pa_latency --history /path/session.jsonl
"""

import argparse
import asyncio
from pathlib import Path
import subprocess
import tempfile

from tests.test_pa_wait_real_path import run_pa_path


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--history", type=Path)
    parser.add_argument("--worker", action="store_true")
    parser.add_argument("--samples", type=int, default=3)
    parser.add_argument("--profile", action="store_true")
    parser.add_argument("--production", action="store_true", help="use production PA wake/configuration/options")
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    root = Path(__file__).resolve().parents[2]
    with tempfile.TemporaryDirectory(prefix="ba-latency-binary-") as directory:
        binary = Path(directory) / "server.test"
        subprocess.run(
            ["go", "test", "-c", "-o", str(binary), "./internal/server"],
            cwd=root / "ba",
            check=True,
            timeout=120,
        )
        asyncio.run(
            run_pa_path(
                args.output,
                binary,
                "pa-latency-production-path.ts" if args.production else "pa-latency-real-path.ts",
                latency=True,
                history_path=args.history,
                worker=args.worker,
                samples=args.samples,
                profile=args.profile,
            )
        )


if __name__ == "__main__":
    main()
