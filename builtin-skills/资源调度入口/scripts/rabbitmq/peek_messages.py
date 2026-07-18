#!/usr/bin/env python3
"""Peek at messages in a RabbitMQ queue without consuming them."""

import argparse
import base64
import json
import sys
import urllib.request
import urllib.parse
import urllib.error


def mgmt_post(config, path, body):
    """Perform an authenticated POST request to RabbitMQ Management API."""
    host = config["host"]
    port = config.get("port", 15672)
    url = f"http://{host}:{port}{path}"
    credentials = base64.b64encode(
        f'{config["user"]}:{config["password"]}'.encode()
    ).decode()
    data = json.dumps(body).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=data,
        headers={
            "Authorization": f"Basic {credentials}",
            "Content-Type": "application/json",
        },
        method="POST",
    )
    with urllib.request.urlopen(req) as resp:
        return json.loads(resp.read().decode("utf-8"))


def main():
    parser = argparse.ArgumentParser(description="Peek at messages in a RabbitMQ queue")
    parser.add_argument("--config", required=True, help="Path to config JSON file")
    parser.add_argument("--queue", required=True, help="Queue name")
    parser.add_argument("--count", type=int, default=5, help="Number of messages to peek (default: 5)")
    args = parser.parse_args()

    with open(args.config, "r", encoding="utf-8") as f:
        config = json.load(f)

    vhost = urllib.parse.quote(config.get("vhost", "/"), safe="")
    queue_name = urllib.parse.quote(args.queue, safe="")

    body = {
        "count": args.count,
        "ackmode": "ack_requeue_true",
        "encoding": "auto",
    }

    try:
        messages_raw = mgmt_post(config, f"/api/queues/{vhost}/{queue_name}/get", body)
    except urllib.error.HTTPError as e:
        if e.code == 404:
            print(json.dumps({"error": f"Queue '{args.queue}' not found"}, ensure_ascii=False))
            sys.exit(1)
        raise

    messages = []
    for msg in messages_raw:
        messages.append({
            "payload": msg.get("payload"),
            "payload_encoding": msg.get("payload_encoding"),
            "routing_key": msg.get("routing_key"),
            "exchange": msg.get("exchange"),
            "redelivered": msg.get("redelivered"),
            "properties": msg.get("properties", {}),
        })

    result = {"queue": args.queue, "count": len(messages), "messages": messages}
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
