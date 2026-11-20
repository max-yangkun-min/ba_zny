#!/usr/bin/env python3
"""列举 HDFS 目录中的文件。"""
import argparse
import json
from hdfs import InsecureClient


def main():
    parser = argparse.ArgumentParser(description="列举 HDFS 目录文件")
    parser.add_argument("--config", required=True, help="数据源配置 JSON 文件路径")
    parser.add_argument("--path", default=None, help="HDFS 目录路径（默认使用配置中的 root_path）")
    args = parser.parse_args()

    with open(args.config) as f:
        config = json.load(f)

    path = args.path if args.path is not None else config.get("root_path", "/")
    client = InsecureClient(config["namenode_url"], user=config.get("user"))

    entries = client.list(path, status=True)
    if not entries:
        print("(无文件)")
        return

    print(f"{'Name':<50} {'Type':<8} {'Size':>12} {'ModificationTime'}")
    print("-" * 100)
    for name, status in entries:
        from datetime import datetime

        mtime = datetime.fromtimestamp(
            status.get("modificationTime", 0) / 1000
        ).strftime("%Y-%m-%d %H:%M:%S")
        ftype = status.get("type", "UNKNOWN")
        size = status.get("length", 0)
        print(f"{name:<50} {ftype:<8} {size:>12} {mtime}")


if __name__ == "__main__":
    main()
