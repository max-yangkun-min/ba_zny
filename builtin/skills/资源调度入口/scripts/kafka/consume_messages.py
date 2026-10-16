#!/usr/bin/env python3
"""Consume messages from a Kafka topic."""

import argparse
import json

from kafka import KafkaConsumer, TopicPartition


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
    parser = argparse.ArgumentParser(description="Consume messages from a Kafka topic")
    parser.add_argument("--config", required=True, help="Path to config JSON file")
    parser.add_argument("--topic", required=True, help="Topic name")
    parser.add_argument("--count", type=int, default=10, help="Number of messages to consume (default: 10)")
    parser.add_argument("--from-beginning", action="store_true", help="Consume from the beginning of the topic")
    args = parser.parse_args()

    with open(args.config, "r", encoding="utf-8") as f:
        config = json.load(f)

    kafka_args = build_kafka_args(config)
    kafka_args["consumer_timeout_ms"] = 10000
    kafka_args["auto_offset_reset"] = "earliest" if args.from_beginning else "latest"

    group_id = config.get("group_id")
    if group_id:
        kafka_args["group_id"] = group_id

    kafka_args["enable_auto_commit"] = False

    consumer = KafkaConsumer(**kafka_args)
    try:
        partitions = [TopicPartition(args.topic, p) for p in (consumer.partitions_for_topic(args.topic) or [])]
        if not partitions:
            print(json.dumps({"topic": args.topic, "count": 0, "messages": [], "warning": "topic 没有 partition / 不存在"}, ensure_ascii=False, indent=2))
            return
        consumer.assign(partitions)
        if args.from_beginning:
            consumer.seek_to_beginning()
        else:
            end_offsets = consumer.end_offsets(partitions)
            beg_offsets = consumer.beginning_offsets(partitions)
            for tp in partitions:
                start = max(beg_offsets[tp], end_offsets[tp] - args.count)
                consumer.seek(tp, start)

        messages = []
        for message in consumer:
            key = message.key.decode("utf-8", errors="replace") if message.key else None
            value = message.value.decode("utf-8", errors="replace") if message.value else None
            messages.append({
                "partition": message.partition,
                "offset": message.offset,
                "key": key,
                "value": value,
                "timestamp": message.timestamp,
            })
            if len(messages) >= args.count:
                break

        result = {"topic": args.topic, "count": len(messages), "messages": messages}
        print(json.dumps(result, ensure_ascii=False, indent=2))
    finally:
        consumer.close()


if __name__ == "__main__":
    main()
