#!/usr/bin/env python3
"""读取和预览本地文件内容。"""
import argparse
import json
import os


def _validate_path(target, base_path):
    real = os.path.realpath(target)
    base = os.path.realpath(base_path)
    if not real.startswith(base + os.sep) and real != base:
        raise ValueError(f"路径 {target} 不在允许范围 {base_path} 内")
    return real


def main():
    parser = argparse.ArgumentParser(description="读取本地文件内容")
    parser.add_argument("--config", required=True, help="数据源配置 JSON 文件路径")
    parser.add_argument("--path", required=True, help="文件路径")
    parser.add_argument("--lines", type=int, default=50, help="显示行数（默认 50）")
    parser.add_argument("--offset", type=int, default=0, help="跳过前 N 行（默认 0）")
    args = parser.parse_args()

    with open(args.config) as f:
        config = json.load(f)

    _validate_path(args.path, config["base_path"])
    encoding = config.get("encoding", "utf-8")

    with open(args.path, "r", encoding=encoding, errors="replace") as f:
        for i, line in enumerate(f):
            if i < args.offset:
                continue
            if i >= args.offset + args.lines:
                break
            print(line.rstrip("\n").rstrip("\r"))


if __name__ == "__main__":
    main()
