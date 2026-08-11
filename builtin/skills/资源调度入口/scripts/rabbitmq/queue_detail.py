#!/usr/bin/env python3
"""Show detailed information for a RabbitMQ queue via Management HTTP API."""

import argparse
import base64
import json
import sys
import urllib.request
import urllib.parse
import urllib.error


def mgmt_get(config, path):
    """Perform an authenticated GET request to RabbitMQ Management API."""
    host = config["host"]
    port = config.get("port", 15672)
    url = f"http://{host}:{port}{path}"
    credentials = base64.b64encode(
        f'{config["user"]}:{config["password"]}'.encode()
    ).decode()
    req = urllib.request.Request(url, headers={"Authorization": f"Basic {credentials}"})
    with urllib.request.urlopen(req) as resp:
        return json.loads(resp.read().decode("utf-8"))


def main():
    parser = argparse.ArgumentParser(description="Show RabbitMQ queue detail")
    parser.add_argument("--config", required=True, help="Path to config JSON file")
    parser.add_argument("--queue", required=True, help="Queue name")
    args = parser.parse_args()

    with open(args.config, "r", encoding="utf-8") as f:
        config = json.load(f)

    vhost = urllib.parse.quote(config.get("vhost", "/"), safe="")
    queue_name = urllib.parse.quote(args.queue, safe="")

    try:
        detail = mgmt_get(config, f"/api/queues/{vhost}/{queue_name}")
    except urllib.error.HTTPError as e:
        if e.code == 404:
            print(json.dumps({"error": f"Queue '{args.queue}' not found"}, ensure_ascii=False))
            sys.exit(1)
        raise

    result = {
        "name": detail.get("name"),
        "state": detail.get("state"),
        "messages": detail.get("messages", 0),
        "messages_ready": detail.get("messages_ready", 0),
        "messages_unacknowledged": detail.get("messages_unacknowledged", 0),
        "consumers": detail.get("consumers", 0),
        "durable": detail.get("durable"),
        "auto_delete": detail.get("auto_delete"),
        "arguments": detail.get("arguments", {}),
        "memory": detail.get("memory"),
    }
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
