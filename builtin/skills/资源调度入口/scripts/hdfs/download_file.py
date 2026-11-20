#!/usr/bin/env python3
"""下载 HDFS 文件到本地。"""
import argparse
import json
from hdfs import InsecureClient


def main():
    parser = argparse.ArgumentParser(description="下载 HDFS 文件")
    parser.add_argument("--config", required=True, help="数据源配置 JSON 文件路径")
    parser.add_argument("--path", required=True, help="HDFS 文件路径")
    parser.add_argument("--output", required=True, help="本地保存路径")
    args = parser.parse_args()

    with open(args.config) as f:
        config = json.load(f)

    client = InsecureClient(config["namenode_url"], user=config.get("user"))
    client.download(args.path, args.output, overwrite=True)
    print(f"已下载: {args.path} -> {args.output}")


if __name__ == "__main__":
    main()
