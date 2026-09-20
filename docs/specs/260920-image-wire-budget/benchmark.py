"""Offline wire-size and event-loop measurement; never prints request content."""
import argparse
import asyncio
import base64
import io
import json
import random
import tempfile
import time
from pathlib import Path

from PIL import Image
from blade_agent.host.sessions.image_assets import ImageAssetStore


def encoded_size(value):
    return len(json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode())


async def measure(call):
    ticks = []
    running = True

    async def heartbeat():
        previous = time.perf_counter()
        while running:
            await asyncio.sleep(0.005)
            now = time.perf_counter()
            ticks.append(max(0, now - previous - 0.005))
            previous = now

    task = asyncio.create_task(heartbeat())
    await asyncio.sleep(0.01)
    start = time.perf_counter()
    result = await asyncio.to_thread(call)
    elapsed = time.perf_counter() - start
    await asyncio.sleep(0.01)
    running = False
    await task
    return result, {"seconds": round(elapsed, 4), "max_loop_lag_ms": round(max(ticks) * 1000, 2)}


def sample():
    messages = []
    for seed in range(4):
        raw = random.Random(seed).randbytes(800 * 400)
        image = Image.frombytes("L", (800, 400), raw).convert("RGBA")
        output = io.BytesIO()
        image.save(output, "PNG", compress_level=0)
        url = "data:image/png;base64," + base64.b64encode(output.getvalue()).decode()
        messages.append({"role": "user", "content": [{"type": "image_url", "image_url": {"url": url}}]})
    return {"messages": messages}


async def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--payload", type=Path)
    args = parser.parse_args()
    body = json.loads(args.payload.read_bytes()) if args.payload else sample()
    with tempfile.TemporaryDirectory() as tmp:
        store = ImageAssetStore(Path(tmp) / "wire-budget")
        wire, cold = await measure(lambda: store.materialize(body["messages"]))
        refs = await asyncio.to_thread(store.externalize, body["messages"])
        _, warm = await measure(lambda: store.materialize(refs))
        before, after = encoded_size(body), encoded_size({**body, "messages": wire})
        print(json.dumps({"before_bytes": before, "after_bytes": after,
                          "reduction_percent": round(100 * (1 - after / before), 2),
                          "cold": cold, "warm": warm}, indent=2))


asyncio.run(main())
