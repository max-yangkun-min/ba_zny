#!/usr/bin/env python3
"""List all queues in a RabbitMQ vhost via Management HTTP API."""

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
    parser = argparse.ArgumentParser(description="List RabbitMQ queues")
    parser.add_argument("--config", required=True, help="Path to config JSON file")
    args = parser.parse_args()

    with open(args.config, "r", encoding="utf-8") as f:
        config = json.load(f)

    vhost = urllib.parse.quote(config.get("vhost", "/"), safe="")
    queues_raw = mgmt_get(config, f"/api/queues/{vhost}")

    queues = []
    for q in queues_raw:
        queues.append({
            "name": q.get("name"),
            "messages": q.get("messages", 0),
            "consumers": q.get("consumers", 0),
            "state": q.get("state"),
        })

    result = {"queues": queues, "count": len(queues)}
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
