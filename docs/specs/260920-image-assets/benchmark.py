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
from blade_agent.host.llm.images import compress_message_images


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
    result = await call()
    elapsed = time.perf_counter() - start
    await asyncio.sleep(0.01)
    running = False
    await task
    return result, {
        "seconds": round(elapsed, 4),
        "max_loop_lag_ms": round(max(ticks, default=0) * 1000, 2),
    }


async def main():
    with tempfile.TemporaryDirectory() as tmp:
        store = ImageAssetStore(Path(tmp) / "benchmark")
        originals = []
        refs = []
        ingest = 0
        for i in range(12):
            image = Image.frombytes(
                "RGB", (1920, 1080), random.Random(i).randbytes(1920 * 1080 * 3)
            )
            buf = io.BytesIO()
            image.save(buf, "JPEG", quality=85)
            raw = buf.getvalue()
            originals.append(
                {
                    "role": "user",
                    "content": [
                        {
                            "type": "image_url",
                            "image_url": {
                                "url": "data:image/jpeg;base64,"
                                + base64.b64encode(raw).decode()
                            },
                        }
                    ],
                }
            )
            start = time.perf_counter()
            refs.append(
                {"role": "user", "content": [await asyncio.to_thread(store.put, raw)]}
            )
            ingest += time.perf_counter() - start

        async def old():
            return compress_message_images(originals)

        _, old_stats = await measure(old)
        _, cold = await measure(lambda: asyncio.to_thread(store.materialize, refs))
        _, warm = await measure(lambda: asyncio.to_thread(store.materialize, refs))
        coldstore = ImageAssetStore(Path(tmp) / "cold")
        import shutil

        coldstore.root.mkdir(parents=True)
        for file in store.root.iterdir():
            if len(file.name) == 64:
                shutil.copyfile(file, coldstore.root / file.name)
        coldrefs = json.loads(
            json.dumps(refs).replace("/sessions/benchmark/", "/sessions/cold/")
        )
        _, first_send = await measure(
            lambda: asyncio.to_thread(coldstore.materialize, coldrefs)
        )
        print(
            json.dumps(
                {
                    "sample": "12 distinct seeded 1920x1080 JPEG images; old 1280/new 2000 policy",
                    "ingestion_seconds": round(ingest, 4),
                    "first_send_after_legacy_migration": first_send,
                    "old_request": old_stats,
                    "new_cold_encoding": cold,
                    "new_warm_encoding": warm,
                    "old_history_bytes": len(json.dumps(originals)),
                    "new_history_bytes": len(json.dumps(refs)),
                },
                indent=2,
            )
        )


asyncio.run(main())
