from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any

import requests


ROOT = Path(__file__).resolve().parents[1]
ENV_PATH = ROOT / ".env"


def load_env_file(path: Path) -> dict[str, str]:
    data: dict[str, str] = {}
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        data[key.strip()] = value.strip()
    return data


def build_payload(model: str, stream: bool, enable_reasoning: bool) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "model": model,
        "stream": stream,
        "messages": [
            {
                "role": "user",
                "content": "请先展示你的推理/思考，再回答：13*17 等于多少？",
            }
        ],
    }
    if enable_reasoning:
        payload["reasoning"] = {"enabled": True}
    return payload


def summarize_non_stream(
    base_url: str, api_key: str, model: str, enable_reasoning: bool
) -> None:
    url = f"{base_url.rstrip('/')}/chat/completions"
    resp = requests.post(
        url,
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
        },
        json=build_payload(model, stream=False, enable_reasoning=enable_reasoning),
        timeout=120,
    )
    print(f"\n=== non-stream reasoning={enable_reasoning} ===")
    print(f"status={resp.status_code}")
    resp.raise_for_status()

    data = resp.json()
    print("top-level keys:", sorted(data.keys()))
    choice = data["choices"][0]
    message = choice.get("message", {})
    print("message keys:", sorted(message.keys()))

    content = message.get("content")
    reasoning = (
        message.get("reasoning")
        or message.get("reasoning_content")
        or message.get("thinking")
        or data.get("reasoning")
        or choice.get("reasoning")
    )
    print("content preview:", repr((content or "")[:200]))
    print("reasoning present:", bool(reasoning))
    if reasoning:
        print("reasoning preview:", repr(str(reasoning)[:500]))


def summarize_stream(
    base_url: str, api_key: str, model: str, enable_reasoning: bool
) -> None:
    url = f"{base_url.rstrip('/')}/chat/completions"
    resp = requests.post(
        url,
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
        },
        json=build_payload(model, stream=True, enable_reasoning=enable_reasoning),
        stream=True,
        timeout=120,
    )
    print(f"\n=== stream reasoning={enable_reasoning} ===")
    print(f"status={resp.status_code}")
    resp.raise_for_status()

    reasoning_parts: list[str] = []
    content_parts: list[str] = []
    raw_reasoning_chunks = 0
    sample_chunks: list[dict[str, Any]] = []
    raw_lines: list[str] = []

    for line in resp.iter_lines(decode_unicode=True):
        if not line or not line.startswith("data: "):
            continue
        if len(raw_lines) < 8:
            raw_lines.append(line)
        payload = line[6:]
        if payload == "[DONE]":
            break
        try:
            chunk = json.loads(payload)
        except json.JSONDecodeError as exc:
            print("json decode error:", exc)
            print("raw line preview:", repr(line[:1000]))
            print("captured raw lines:")
            for raw in raw_lines:
                print(repr(raw[:1000]))
            return
        if len(sample_chunks) < 5:
            sample_chunks.append(chunk)
        for choice in chunk.get("choices", []):
            delta = choice.get("delta", {})
            if delta.get("content"):
                content_parts.append(delta["content"])

            for key in ("reasoning", "reasoning_content", "thinking"):
                value = delta.get(key)
                if value:
                    raw_reasoning_chunks += 1
                    reasoning_parts.append(str(value))

            model_extra = delta.get("model_extra")
            if isinstance(model_extra, dict):
                for key in ("reasoning", "reasoning_content", "thinking"):
                    value = model_extra.get(key)
                    if value:
                        raw_reasoning_chunks += 1
                        reasoning_parts.append(str(value))

    print("reasoning chunk count:", raw_reasoning_chunks)
    print("content preview:", repr("".join(content_parts)[:200]))
    print("reasoning preview:", repr("".join(reasoning_parts)[:500]))
    print("sample chunk keys:", [sorted(chunk.keys()) for chunk in sample_chunks[:3]])
    if sample_chunks:
        print(
            "first chunk preview:",
            json.dumps(sample_chunks[0], ensure_ascii=False)[:600],
        )


def main() -> None:
    env = load_env_file(ENV_PATH)
    base_url = os.environ.get("BASE_URL", env["BASE_URL"])
    api_key = os.environ.get("API_KEY", env["API_KEY"])
    model = os.environ.get("MODEL_ID", env["MODEL_ID"])

    print(f"base_url={base_url}")
    print(f"model={model}")

    summarize_non_stream(base_url, api_key, model, enable_reasoning=False)
    summarize_stream(base_url, api_key, model, enable_reasoning=False)
    summarize_non_stream(base_url, api_key, model, enable_reasoning=True)
    summarize_stream(base_url, api_key, model, enable_reasoning=True)


if __name__ == "__main__":
    main()
