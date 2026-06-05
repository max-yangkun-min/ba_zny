#!/usr/bin/env python3
"""List all topics in a RocketMQ cluster via mqadmin CLI."""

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
    parser = argparse.ArgumentParser(description="List RocketMQ topics")
    parser.add_argument("--config", required=True, help="Path to config JSON file")
    args = parser.parse_args()

    with open(args.config, "r", encoding="utf-8") as f:
        config = json.load(f)

    namesrv = config["namesrv_addr"]
    env = build_env(config)

    cmd = ["mqadmin", "topicList", "-n", namesrv]
    proc = subprocess.run(cmd, capture_output=True, text=True, env=env)

    if proc.returncode != 0:
        print(json.dumps({"error": proc.stderr.strip() or "mqadmin command failed"}, ensure_ascii=False))
        sys.exit(1)

    lines = [line.strip() for line in proc.stdout.strip().splitlines() if line.strip()]
    # Filter out header lines that mqadmin may produce
    topics = [line for line in lines if not line.startswith("#") and not line.startswith("topic")]

    result = {"topics": topics, "count": len(topics)}
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
