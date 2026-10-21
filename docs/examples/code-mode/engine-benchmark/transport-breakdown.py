"""Standard-library microbenchmark, invoked by transport-breakdown.mjs."""

import hashlib
import json
import os
import platform
import statistics
import sys
import time
from pathlib import Path


def encode(value):
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False)


def main():
    fixture, folder, samples, warmup = sys.argv[1:]
    samples, warmup = int(samples), int(warmup)
    raw = Path(fixture).read_bytes()
    text = raw.decode("utf-8")
    payload = json.loads(text)
    assert encode(payload) == text
    bars = payload["bars"]
    jsonl = "".join(encode(row) + "\n" for row in bars)
    jsonl_bytes = jsonl.encode("utf-8")
    expected = {
        "selected": sorted({bar["code"] for bar in bars if bar["close"] >= 99}),
        "analyzed": len(bars),
    }
    measurements = {}

    def equal(actual, wanted):
        assert actual == wanted

    def measure(name, action, verify):
        for _ in range(warmup):
            verify(action())
        times = []
        for _ in range(samples):
            start = time.perf_counter_ns()
            result = action()
            times.append((time.perf_counter_ns() - start) / 1e6)
            verify(result)
        ordered = sorted(times)
        measurements[name] = {
            "samples_ms": times,
            "median_ms": statistics.median(times),
            "p95_ms": ordered[(samples * 95 + 99) // 100 - 1],
        }

    measure("json_dumps", lambda: encode(payload), lambda x: equal(x, text))
    measure("utf8_encode", lambda: text.encode("utf-8"), lambda x: equal(x, raw))
    measure("utf8_decode", lambda: raw.decode("utf-8"), lambda x: equal(x, text))
    measure("json_loads", lambda: json.loads(text), lambda x: equal(x, payload))
    measure("jsonl_dumps", lambda: "".join(encode(row) + "\n" for row in bars), lambda x: equal(x, jsonl))
    measure("jsonl_loads", lambda: [json.loads(line) for line in jsonl.splitlines()], lambda x: equal(x, bars))
    measure(
        "compute",
        lambda: {"selected": sorted({bar["code"] for bar in bars if bar["close"] >= 99}), "analyzed": len(bars)},
        lambda x: equal(x, expected),
    )
    result_json = encode(expected)
    measure("result_dumps", lambda: encode(expected), lambda x: equal(x, result_json))
    path = Path(folder) / "python-buffered.bin"
    durable = Path(folder) / "python-durable.bin"

    def write(data, target=path, sync=False):
        with target.open("wb") as output:
            output.write(data)
            if sync:
                output.flush()
                os.fsync(output.fileno())

    write(raw)
    measure("file_write_buffered", lambda: write(raw), lambda _: equal(path.read_bytes(), raw))
    measure("file_read_buffered", path.read_bytes, lambda x: equal(x, raw))
    measure("file_write_fsync", lambda: write(raw, durable, True), lambda _: equal(durable.read_bytes(), raw))
    measure("jsonl_file_write_buffered", lambda: write(jsonl_bytes), lambda _: equal(path.read_bytes(), jsonl_bytes))
    measure("jsonl_file_read_buffered", path.read_bytes, lambda x: equal(x, jsonl_bytes))
    print(json.dumps({
        "version": platform.python_version(),
        "platform": platform.system(),
        "input_sha256": hashlib.sha256(raw).hexdigest(),
        "jsonl_bytes": len(jsonl_bytes),
        "result": expected,
        "measurements": measurements,
    }))


if __name__ == "__main__":
    main()
