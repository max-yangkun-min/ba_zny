#!/usr/bin/env python3
"""Describe a Kafka topic (partitions, replicas)."""

import argparse
import json
import sys

from kafka import KafkaConsumer


def build_kafka_args(config):
    """Build keyword arguments for KafkaConsumer from config."""
    kwargs = {"bootstrap_servers": config["bootstrap_servers"]}
    security = config.get("security_protocol", "PLAINTEXT")
    kwargs["security_protocol"] = security
    if "SASL" in security:
        kwargs["sasl_mechanism"] = config.get("sasl_mechanism", "PLAIN")
        kwargs["sasl_plain_username"] = config.get("sasl_plain_username")
        kwargs["sasl_plain_password"] = config.get("sasl_plain_password")
    return kwargs


def main():
    parser = argparse.ArgumentParser(description="Describe a Kafka topic")
    parser.add_argument("--config", required=True, help="Path to config JSON file")
    parser.add_argument("--topic", required=True, help="Topic name")
    args = parser.parse_args()

    with open(args.config, "r", encoding="utf-8") as f:
        config = json.load(f)

    consumer = KafkaConsumer(**build_kafka_args(config))
    try:
        partitions = consumer.partitions_for_topic(args.topic)
        if partitions is None:
            print(json.dumps({"error": f"Topic '{args.topic}' not found"}, ensure_ascii=False))
            sys.exit(1)

        partition_info = []
        for p in sorted(partitions):
            partition_info.append({"partition": p})

        result = {
            "topic": args.topic,
            "partition_count": len(partitions),
            "partitions": partition_info,
        }
        print(json.dumps(result, ensure_ascii=False, indent=2))
    finally:
        consumer.close()


if __name__ == "__main__":
    main()
