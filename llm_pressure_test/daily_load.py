"""Fixed-workload capacity run with one independently authenticated user per worker."""
from __future__ import annotations

import argparse
import asyncio
import json
import math
import platform
import signal
import sys
import time

import httpx
from collections import Counter
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "agent-kit-python" / "src"))
from blade_agent_kit import BladeAgentClient
from blade_agent_kit.events import ChatEnd, RawEvent, SystemError


def percentiles(values: list[float]) -> dict[str, float | None]:
    ordered = sorted(values)
    return {f"p{p}": ordered[max(0, math.ceil(len(ordered) * p / 100) - 1)] if ordered else None
            for p in (50, 95, 99)}


async def run(args: argparse.Namespace) -> None:
    deadline = time.monotonic() + args.timeout
    async with httpx.AsyncClient(timeout=5) as probe:
        while True:
            try:
                response = await probe.get(args.base_url.rstrip("/") + "/api/health")
                response.raise_for_status()
                break
            except httpx.HTTPError:
                if time.monotonic() >= deadline:
                    raise
                await asyncio.sleep(0.25)
    identities = json.loads(args.identities.read_text())
    if len(identities) < args.concurrency or len({i["user"] for i in identities}) != len(identities):
        raise ValueError("identities must contain enough distinct users")
    workload = json.loads(args.workload.read_text())
    ready = asyncio.Event()
    preparation = asyncio.Semaphore(args.setup_concurrency)
    prepared = 0
    results = []
    started = time.monotonic()
    measured_start = None

    async def worker(index: int) -> None:
        nonlocal prepared, measured_start
        identity = identities[index]
        item = {"user": identity["user"], "session": None, "rounds": [], "setup_error": None}
        results.append(item)
        try:
            async with BladeAgentClient(args.base_url, token=identity["token"], timeout=args.timeout) as client:
                async with preparation:
                    session = await client.create_session(intent=f"capacity-{index}", model=args.model)
                item["session"] = session.id
                prepared += 1
                if prepared == args.concurrency:
                    measured_start = time.monotonic()
                    ready.set()
                await ready.wait()
                for step in range(args.rounds):
                    case = workload[(index + step) % len(workload)]
                    mark = f"capacity:{index}:{step}"
                    sample = {"case": case["name"], "marker": mark, "status": "missing_chat_end",
                              "ttft_ms": None, "elapsed_ms": None, "error": None}
                    item["rounds"].append(sample)
                    begin = time.monotonic()
                    try:
                        async with asyncio.timeout(args.timeout):
                            async for event in client.chat(session.id, case["prompt"] + "\n" + mark, model=args.model):
                                if isinstance(event, RawEvent) and event.kind == "llm:content:delta" and event.payload.get("content"):
                                    if sample["ttft_ms"] is None:
                                        sample["ttft_ms"] = (time.monotonic() - begin) * 1000
                                if isinstance(event, ChatEnd):
                                    sample["status"] = event.status
                                elif isinstance(event, SystemError):
                                    sample["status"], sample["error"] = "system_error", event.message
                    except Exception as exc:
                        sample["status"], sample["error"] = type(exc).__name__, str(exc)
                    sample["elapsed_ms"] = (time.monotonic() - begin) * 1000
        except Exception as exc:
            item["setup_error"] = f"{type(exc).__name__}: {exc}"
            prepared += 1
            if prepared == args.concurrency:
                measured_start = time.monotonic()
                ready.set()

    stop = asyncio.Event()
    stop_reason = None
    loop = asyncio.get_running_loop()
    loop.add_signal_handler(signal.SIGTERM, stop.set)
    async def guard() -> None:
        nonlocal stop_reason
        while not stop.is_set():
            if args.min_available_mb and Path("/proc/meminfo").exists():
                lines = Path("/proc/meminfo").read_text().splitlines()
                available = next(int(line.split()[1]) for line in lines if line.startswith("MemAvailable:")) / 1024
                if available < args.min_available_mb:
                    stop_reason = f"resource_guard: MemAvailable={available:.0f} MB"
                    stop.set()
                    return
            await asyncio.sleep(1)
    tasks = [asyncio.create_task(worker(i)) for i in range(args.concurrency)]
    completion = asyncio.gather(*tasks)
    stopping = asyncio.create_task(stop.wait())
    guarding = asyncio.create_task(guard())
    await asyncio.wait([completion, stopping], return_when=asyncio.FIRST_COMPLETED)
    if not completion.done():
        stop_reason = stop_reason or "SIGTERM"
        for task in tasks:
            task.cancel()
        await asyncio.gather(completion, return_exceptions=True)
    stopping.cancel()
    guarding.cancel()
    await asyncio.gather(stopping, guarding, return_exceptions=True)
    for result in results:
        for sample in result["rounds"]:
            if sample["elapsed_ms"] is None:
                sample["status"] = "canceled"
                sample["elapsed_ms"] = None
    elapsed = time.monotonic() - started
    measured = time.monotonic() - (measured_start or started)
    completed = sum(s["status"] == "completed" for r in results for s in r["rounds"])
    samples = [s for r in results for s in r["rounds"]]
    statuses = Counter(s["status"] for s in samples)
    report = {"machine": platform.uname()._asdict(), "concurrency": args.concurrency, "setup_concurrency": args.setup_concurrency,
              "rounds": args.rounds, "workload": workload, "wall_seconds": elapsed,
              "measurement_seconds": measured, "completed": completed,
              "attempts": len(samples), "status_counts": statuses,
              "stop_reason": stop_reason,
              "setup_errors": sum(r["setup_error"] is not None for r in results),
              "throughput_completed_per_second": completed / measured,
              "latency_ms": percentiles([s["elapsed_ms"] for s in samples if s["elapsed_ms"] is not None]),
              "ttft_ms": percentiles([s["ttft_ms"] for s in samples if s["ttft_ms"] is not None]),
              "workers": sorted(results, key=lambda r: r["user"])}
    args.output.write_text(json.dumps(report, ensure_ascii=False, indent=2))
    print(json.dumps({k: v for k, v in report.items() if k != "workers"}, ensure_ascii=False))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base-url", required=True)
    parser.add_argument("--model", default="mock-tool-call-writer")
    parser.add_argument("--identities", type=Path, required=True, help="Private JSON [{user,token}]; tokens are never copied to results")
    parser.add_argument("--workload", type=Path, required=True, help="JSON [{name,prompt}], proportion set by repetition")
    parser.add_argument("--concurrency", type=int, required=True)
    parser.add_argument("--setup-concurrency", type=int, default=4)
    parser.add_argument("--rounds", type=int, default=3)
    parser.add_argument("--timeout", type=float, default=180)
    parser.add_argument("--min-available-mb", type=int, default=0, help="External resource guard for shared validation machines")
    parser.add_argument("--output", type=Path, required=True)
    asyncio.run(run(parser.parse_args()))
