#!/usr/bin/env python3
"""预览 HDFS 文件的文本内容。"""
import argparse
import json
from hdfs import InsecureClient


def main():
    parser = argparse.ArgumentParser(description="预览 HDFS 文件内容")
    parser.add_argument("--config", required=True, help="数据源配置 JSON 文件路径")
    parser.add_argument("--path", required=True, help="HDFS 文件路径")
    parser.add_argument("--lines", type=int, default=50, help="显示行数（默认 50）")
    args = parser.parse_args()

    with open(args.config) as f:
        config = json.load(f)

    client = InsecureClient(config["namenode_url"], user=config.get("user"))

    with client.read(args.path, encoding="utf-8") as reader:
        for i, line in enumerate(reader):
            if i >= args.lines:
                break
            print(line.rstrip("\n").rstrip("\r"))


if __name__ == "__main__":
    main()
