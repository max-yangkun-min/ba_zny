#!/usr/bin/env python3
"""Query a message by offset in a RocketMQ topic via mqadmin CLI."""

import argparse
import json
import os
import subprocess
import sys


def build_env(config):
    """Build environment variables with optional access key/secret."""
    env = os.environ.copy()
    if config.get("access_key"):
        env["ROCKETMQ_ACCESS_KEY"] = config["access_key"]
    if config.get("secret_key"):
        env["ROCKETMQ_SECRET_KEY"] = config["secret_key"]
    return env


def main():
    parser = argparse.ArgumentParser(description="Query RocketMQ message by offset")
    parser.add_argument("--config", required=True, help="Path to config JSON file")
    parser.add_argument("--topic", required=True, help="Topic name")
    parser.add_argument("--partition", type=int, default=0, help="Partition (queue) ID (default: 0)")
    parser.add_argument("--offset", type=int, default=0, help="Message offset (default: 0)")
    args = parser.parse_args()

    with open(args.config, "r", encoding="utf-8") as f:
        config = json.load(f)

    namesrv = config["namesrv_addr"]
    env = build_env(config)

    cmd = [
        "mqadmin", "queryMsgByOffset",
        "-n", namesrv,
        "-t", args.topic,
        "-i", str(args.partition),
        "-o", str(args.offset),
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True, env=env)

    if proc.returncode != 0:
        print(json.dumps({"error": proc.stderr.strip() or "mqadmin command failed"}, ensure_ascii=False))
        sys.exit(1)

    print(proc.stdout)


if __name__ == "__main__":
    main()
