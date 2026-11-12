"""Run with uv run python -m tests.benchmarks.prepare_latency from the repo root."""

import argparse
import asyncio
import json
import tempfile
import time
from pathlib import Path
from pytest import MonkeyPatch
from tests._helpers.latency import bind_shared_instruction_home
from tests._helpers.model_http import offline_model_metadata
from tests.test_s1_prechat_resource_sync import query_engine
from blade_agent.host.sessions.history import history_content_digest
from blade_agent.server.routes import internal_runner


async def main(history_path=None):
    with (
        tempfile.TemporaryDirectory(prefix="ba-4470-bench-") as directory,
        MonkeyPatch.context() as patch,
    ):
        metadata = offline_model_metadata.__wrapped__(patch)
        next(metadata)
        engine = query_engine.__wrapped__(Path(directory), patch, None)
        home = bind_shared_instruction_home(engine, patch, "s1", "alice")
        (home / ".agents" / "AGENTS.md").write_text(
            "Fixture shared-HOME instructions", encoding="utf-8"
        )
        # Skip external registry work only: it is not part of history/Context preparation.
        from unittest.mock import AsyncMock

        engine._pre_chat_resource_sync = AsyncMock()
        path = engine.session_manager.history_dir("s1") / "session.jsonl"
        header = path.read_bytes()
        if history_path is not None:
            with path.open("wb") as target, Path(history_path).open("rb") as source:
                target.write(header)
                for line in source:
                    if json.loads(line).get("kind") != "session_header":
                        target.write(line)
        else:
            with path.open("ab") as stream:
                for i in range(16_000):
                    stream.write(
                        (
                            json.dumps(
                                {
                                    "kind": "message",
                                    "id": f"m{i}",
                                    "parent_id": f"m{i - 1}" if i else None,
                                    "message": {"role": "user", "content": "x" * 3500},
                                }
                            )
                            + "\n"
                        ).encode()
                    )
                stream.write(
                    (
                        json.dumps(
                            {
                                "kind": "compaction",
                                "id": "compact",
                                "parent_id": "m15999",
                                "message": {"role": "user", "content": "summary"},
                                "data": {
                                    "summary_range": {
                                        "start_entry_id": "m0",
                                        "end_entry_id": "m15999",
                                    }
                                },
                            }
                        )
                        + "\n"
                    ).encode()
                )
        lookup = internal_runner.PrepareLookup(
            session_id="s1",
            user_id="alice",
            input=internal_runner.ChatInput(
                message="benchmark",
                mode_override="executing",
                received_at="2026-11-12T10:00:00Z",
            ),
        )

        def measure(fn):
            start = time.perf_counter()
            value = fn()
            return value, (time.perf_counter() - start) * 1000

        store, cold = measure(lambda: engine.session_manager.history_store("s1"))
        _, digest = measure(lambda: history_content_digest(path))
        times = []
        cache = []
        try:
            for i in range(6):
                with path.open("ab") as stream:
                    stream.write(
                        (
                            json.dumps({"kind": "run_end", "run_id": f"bench-{i}"})
                            + "\n"
                        ).encode()
                    )
                _, t = measure(lambda: engine.session_manager.history_store("s1"))
                cache.append(t)
                # Measure prepare after a separate append too, so its own
                # incremental refresh is included rather than prewarmed away.
                with path.open("ab") as stream:
                    stream.write((json.dumps({"kind": "run_end", "run_id": f"prepare-{i}"}) + "\n").encode())
                start = time.perf_counter()
                prepared = await internal_runner.prepare_run(lookup, None, engine)
                times.append((time.perf_counter() - start) * 1000)
            print(
                json.dumps(
                    {
                        "bytes": path.stat().st_size,
                        "lines": sum(1 for _ in path.open("rb")),
                        "cold_history_ms": cold,
                        "digest_ms": digest,
                        "incremental_history_ms": cache,
                        "full_prepare_ms": times,
                        "atoms": len(prepared["atoms"]),
                        "note": "real Python prepare/Context with fixture sandbox, offline metadata, external resource sync excluded",
                    },
                    indent=2,
                )
            )
        finally:
            await engine._resources.sync.cancel("s1")
            try:
                next(metadata)
            except StopIteration:
                pass


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--history",
        type=Path,
        help="anonymized session.jsonl; omitted for the 16000-user pressure shape",
    )
    asyncio.run(main(parser.parse_args().history))
