#!/usr/bin/env python3
"""查看本地文件的详细信息。"""
import argparse
import json
import os
from datetime import datetime


def _validate_path(target, base_path):
    real = os.path.realpath(target)
    base = os.path.realpath(base_path)
    if not real.startswith(base + os.sep) and real != base:
        raise ValueError(f"路径 {target} 不在允许范围 {base_path} 内")
    return real


def main():
    parser = argparse.ArgumentParser(description="查看本地文件信息")
    parser.add_argument("--config", required=True, help="数据源配置 JSON 文件路径")
    parser.add_argument("--path", required=True, help="文件路径")
    args = parser.parse_args()

    with open(args.config) as f:
        config = json.load(f)

    _validate_path(args.path, config["base_path"])

    stat = os.stat(args.path)
    mtime = datetime.fromtimestamp(stat.st_mtime).strftime("%Y-%m-%d %H:%M:%S")
    ctime = datetime.fromtimestamp(stat.st_ctime).strftime("%Y-%m-%d %H:%M:%S")
    encoding = config.get("encoding", "utf-8")

    print(f"Path:     {os.path.realpath(args.path)}")
    print(f"Size:     {stat.st_size} bytes")
    print(f"Modified: {mtime}")
    print(f"Created:  {ctime}")
    print(f"Encoding: {encoding}")


if __name__ == "__main__":
    main()
