#!/usr/bin/env python3
"""Show consumer group offsets for a Kafka consumer group."""

import argparse
import json
import sys

from kafka import KafkaAdminClient


def build_kafka_args(config):
    """Build keyword arguments for Kafka clients from config."""
    kwargs = {"bootstrap_servers": config["bootstrap_servers"]}
    security = config.get("security_protocol", "PLAINTEXT")
    kwargs["security_protocol"] = security
    if "SASL" in security:
        kwargs["sasl_mechanism"] = config.get("sasl_mechanism", "PLAIN")
        kwargs["sasl_plain_username"] = config.get("sasl_plain_username")
        kwargs["sasl_plain_password"] = config.get("sasl_plain_password")
    return kwargs


def main():
    parser = argparse.ArgumentParser(description="Show Kafka consumer group offsets")
    parser.add_argument("--config", required=True, help="Path to config JSON file")
    parser.add_argument("--group", default=None, help="Consumer group ID (default: from config group_id)")
    args = parser.parse_args()

    with open(args.config, "r", encoding="utf-8") as f:
        config = json.load(f)

    group_id = args.group or config.get("group_id")
    if not group_id:
        print(json.dumps({"error": "No group specified. Use --group or set group_id in config."}, ensure_ascii=False))
        sys.exit(1)

    admin = KafkaAdminClient(**build_kafka_args(config))
    try:
        offsets = admin.list_consumer_group_offsets(group_id)
        offset_info = []
        for tp, offset_meta in sorted(offsets.items(), key=lambda x: (x[0].topic, x[0].partition)):
            offset_info.append({
                "topic": tp.topic,
                "partition": tp.partition,
                "committed_offset": offset_meta.offset,
                "metadata": offset_meta.metadata,
            })

        result = {"group_id": group_id, "offsets": offset_info}
        print(json.dumps(result, ensure_ascii=False, indent=2))
    finally:
        admin.close()


if __name__ == "__main__":
    main()
