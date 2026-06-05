#!/usr/bin/env python3
"""Show consumer group progress in a RocketMQ cluster via mqadmin CLI."""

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
    parser = argparse.ArgumentParser(description="Show RocketMQ consumer group progress")
    parser.add_argument("--config", required=True, help="Path to config JSON file")
    parser.add_argument("--group", default=None, help="Consumer group ID (default: from config group_id)")
    args = parser.parse_args()

    with open(args.config, "r", encoding="utf-8") as f:
        config = json.load(f)

    group_id = args.group or config.get("group_id")
    if not group_id:
        print(json.dumps({"error": "No group specified. Use --group or set group_id in config."}, ensure_ascii=False))
        sys.exit(1)

    namesrv = config["namesrv_addr"]
    env = build_env(config)

    cmd = ["mqadmin", "consumerProgress", "-n", namesrv, "-g", group_id]
    proc = subprocess.run(cmd, capture_output=True, text=True, env=env)

    if proc.returncode != 0:
        print(json.dumps({"error": proc.stderr.strip() or "mqadmin command failed"}, ensure_ascii=False))
        sys.exit(1)

    print(proc.stdout)


if __name__ == "__main__":
    main()
