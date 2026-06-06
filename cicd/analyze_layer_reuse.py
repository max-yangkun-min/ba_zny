#!/usr/bin/env python3
"""Compare image layer reuse against the latest available previous tag."""

from __future__ import annotations

import argparse
import json
import subprocess
import sys


def inspect_raw(ref: str) -> dict | None:
    proc = subprocess.run(
        ["docker", "buildx", "imagetools", "inspect", "--raw", ref],
        check=False,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        text=True,
    )
    if proc.returncode != 0 or not proc.stdout.strip():
        return None
    try:
        return json.loads(proc.stdout)
    except json.JSONDecodeError:
        return None


def is_index(data: dict) -> bool:
    media_type = data.get("mediaType", "")
    return media_type.endswith(".index.v1+json") or media_type.endswith(".list.v2+json")


def select_platform_digest(data: dict, arch: str) -> str | None:
    for manifest in data.get("manifests", []):
        platform = manifest.get("platform") or {}
        if platform.get("os") != "linux" or platform.get("architecture") != arch:
            continue
        media_type = manifest.get("mediaType", "")
        if "attestation-manifest" in json.dumps(manifest.get("annotations") or {}):
            continue
        if media_type.endswith(".index.v1+json") or media_type.endswith(".list.v2+json"):
            continue
        return manifest.get("digest")
    return None


def resolve_layers(image: str, tag: str, arch: str) -> dict[str, int] | None:
    data = inspect_raw(f"{image}:{tag}")
    if data is None:
        return None

    if is_index(data):
        digest = select_platform_digest(data, arch)
        if not digest:
            return None
        data = inspect_raw(f"{image}@{digest}")
        if data is None:
            return None

    layers = data.get("layers") or []
    if not layers:
        return None
    return {layer["digest"]: int(layer.get("size", 0)) for layer in layers}


def fmt_bytes(value: int) -> str:
    if value >= 1024**3:
        return f"{value / 1024**3:.1f} GB"
    return f"{value / 1024**2:.1f} MB"


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--image", required=True)
    parser.add_argument("--current-tag", required=True)
    parser.add_argument("--previous-tags", nargs="+", required=True)
    parser.add_argument("--arch", default="amd64")
    args = parser.parse_args()

    current = resolve_layers(args.image, args.current_tag, args.arch)
    if current is None:
        print("（镜像层分析失败，无法解析当前镜像）")
        return 0

    previous_tag = None
    previous = None
    for tag in args.previous_tags:
        if tag == args.current_tag:
            continue
        previous = resolve_layers(args.image, tag, args.arch)
        if previous is not None:
            previous_tag = tag
            break

    if previous is None or previous_tag is None:
        print("（首次发布或无可解析历史镜像可比较）")
        return 0

    shared_digests = set(current) & set(previous)
    new_only = set(current) - shared_digests
    shared_size = sum(current[digest] for digest in shared_digests)
    new_size = sum(current[digest] for digest in new_only)
    total_size = sum(current.values())
    reuse_pct = (shared_size / total_size * 100) if total_size > 0 else 0

    print(
        f"与 {previous_tag} 相比（{args.arch}）：复用 {fmt_bytes(shared_size)}"
        f"（{reuse_pct:.0f}%），新拉取 {fmt_bytes(new_size)}，总大小 {fmt_bytes(total_size)}"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
