#!/usr/bin/env python3
"""Show POP3 mailbox statistics (message count, total size)."""

import argparse
import json
import poplib
import sys


def connect(config):
    """Connect and login to the POP3 server."""
    host = config["host"]
    port = config.get("port", 995)
    if config.get("ssl", True):
        pop = poplib.POP3_SSL(host, port)
    else:
        pop = poplib.POP3(host, port)
    pop.user(config["user"])
    pop.pass_(config["password"])
    return pop


def main():
    parser = argparse.ArgumentParser(description="Show POP3 mailbox statistics")
    parser.add_argument("--config", required=True, help="Path to config JSON file")
    args = parser.parse_args()

    with open(args.config, "r", encoding="utf-8") as f:
        config = json.load(f)

    pop = connect(config)
    try:
        count, total_size = pop.stat()
        result = {
            "message_count": count,
            "total_size_bytes": total_size,
            "total_size_mb": round(total_size / (1024 * 1024), 2),
        }
        print(json.dumps(result, ensure_ascii=False, indent=2))
    finally:
        pop.quit()


if __name__ == "__main__":
    main()
