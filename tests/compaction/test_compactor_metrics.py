from __future__ import annotations

import asyncio
import json
from pathlib import Path

from .conftest import golden_summary, load_fixture

FIXTURES = [
    "conversation_refactor.json",
    "conversation_debug.json",
    "conversation_long_tool.json",
]


def test_compression_ratio_benchmark(fake_compactor) -> None:
    report: dict[str, dict[str, float]] = {}
    for fixture_name in FIXTURES:
        fixture_data = load_fixture(fixture_name)
        fixture = fake_compactor(
            history_entries=fixture_data.entries,
            responses=[golden_summary(fixture_data.meta)],
        )
        result = asyncio.run(
            fixture.compactor.run(
                session_id="session-1",
                branch_tip=fixture.history_store.active_branch,
                cancel_event=asyncio.Event(),
                trigger="manual",
            )
        )
        report[fixture_name] = {
            "tokens_before": result.tokens_before,
            "tokens_after": result.tokens_after,
            "saved_ratio": result.saved_ratio,
        }
    output_path = Path(__file__).parent / "benchmark_report.json"
    output_path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
