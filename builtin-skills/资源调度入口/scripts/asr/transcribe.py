#!/usr/bin/env python3
"""Transcribe an audio file via an OpenAI Whisper-compatible endpoint.

Usage:
    python transcribe.py --config config.json --audio path/to/audio.wav

config.json schema (matches the `tool/asr` resource):
    {
      "base_url":   "http://192.168.130.21:30002",
      "model_name": "qwen3-asr",
      "api_key":    "",                # optional
      "language":   ""                  # optional, e.g. "zh" / "en"
    }
"""

import argparse
import json
import sys
from pathlib import Path

import requests


def load_config(path: str) -> dict:
    with open(path, "r", encoding="utf-8") as f:
        cfg = json.load(f)
    if not isinstance(cfg, dict):
        raise SystemExit("config must be a JSON object")
    if not cfg.get("base_url"):
        raise SystemExit("config.base_url is required")
    if not cfg.get("model_name"):
        raise SystemExit("config.model_name is required")
    return cfg


def transcribe(cfg: dict, audio_path: str, language: str | None) -> dict:
    url = cfg["base_url"].rstrip("/") + "/v1/audio/transcriptions"
    headers = {}
    if cfg.get("api_key"):
        headers["Authorization"] = f"Bearer {cfg['api_key']}"

    data = {"model": cfg["model_name"]}
    lang = language or cfg.get("language") or ""
    if lang:
        data["language"] = lang

    audio_bytes = Path(audio_path).read_bytes()
    files = {"file": (Path(audio_path).name, audio_bytes, "application/octet-stream")}

    resp = requests.post(url, headers=headers, data=data, files=files, timeout=120)
    resp.raise_for_status()
    return resp.json()


def main() -> None:
    parser = argparse.ArgumentParser(description="Transcribe audio via OpenAI-compatible ASR")
    parser.add_argument("--config", required=True, help="Path to config JSON file")
    parser.add_argument("--audio", required=True, help="Path to audio file (wav/mp3/...)")
    parser.add_argument("--language", default=None, help="Override language hint")
    args = parser.parse_args()

    cfg = load_config(args.config)
    raw = transcribe(cfg, args.audio, args.language)
    print(json.dumps({"text": raw.get("text", ""), "raw": raw}, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    try:
        main()
    except requests.HTTPError as e:
        print(json.dumps({"error": f"HTTP {e.response.status_code}", "body": e.response.text}, ensure_ascii=False), file=sys.stderr)
        sys.exit(2)
    except Exception as e:
        print(json.dumps({"error": str(e)}, ensure_ascii=False), file=sys.stderr)
        sys.exit(1)
