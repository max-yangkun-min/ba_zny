#!/usr/bin/env python3
"""List all topics in a Kafka cluster."""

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
    parser = argparse.ArgumentParser(description="List all Kafka topics")
    parser.add_argument("--config", required=True, help="Path to config JSON file")
    args = parser.parse_args()

    with open(args.config, "r", encoding="utf-8") as f:
        config = json.load(f)

    consumer = KafkaConsumer(**build_kafka_args(config))
    try:
        topics = sorted(consumer.topics())
        result = {"topics": topics, "count": len(topics)}
        print(json.dumps(result, ensure_ascii=False, indent=2))
    finally:
        consumer.close()


if __name__ == "__main__":
    main()
