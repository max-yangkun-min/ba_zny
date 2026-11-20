#!/usr/bin/env python3
"""查看 HDFS 文件或目录的状态信息。"""
import argparse
import json
from datetime import datetime
from hdfs import InsecureClient


def main():
    parser = argparse.ArgumentParser(description="查看 HDFS 文件/目录状态")
    parser.add_argument("--config", required=True, help="数据源配置 JSON 文件路径")
    parser.add_argument("--path", required=True, help="HDFS 文件或目录路径")
    args = parser.parse_args()

    with open(args.config) as f:
        config = json.load(f)

    client = InsecureClient(config["namenode_url"], user=config.get("user"))
    status = client.status(args.path)

    mtime = datetime.fromtimestamp(
        status.get("modificationTime", 0) / 1000
    ).strftime("%Y-%m-%d %H:%M:%S")
    atime = datetime.fromtimestamp(
        status.get("accessTime", 0) / 1000
    ).strftime("%Y-%m-%d %H:%M:%S")

    print(f"Path:              {args.path}")
    print(f"Type:              {status.get('type', 'UNKNOWN')}")
    print(f"Size:              {status.get('length', 0)}")
    print(f"Replication:       {status.get('replication', 0)}")
    print(f"Block Size:        {status.get('blockSize', 0)}")
    print(f"Permission:        {status.get('permission', 'N/A')}")
    print(f"Owner:             {status.get('owner', 'N/A')}")
    print(f"Group:             {status.get('group', 'N/A')}")
    print(f"Modification Time: {mtime}")
    print(f"Access Time:       {atime}")


if __name__ == "__main__":
    main()
