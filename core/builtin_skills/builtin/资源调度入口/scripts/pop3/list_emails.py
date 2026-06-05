#!/usr/bin/env python3
"""List recent emails from a POP3 mailbox."""

import argparse
import email
import email.header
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


def decode_header_value(value):
    """Decode an email header value."""
    if value is None:
        return ""
    decoded_parts = email.header.decode_header(value)
    result = []
    for part, charset in decoded_parts:
        if isinstance(part, bytes):
            result.append(part.decode(charset or "utf-8", errors="replace"))
        else:
            result.append(part)
    return "".join(result)


def main():
    parser = argparse.ArgumentParser(description="List recent POP3 emails")
    parser.add_argument("--config", required=True, help="Path to config JSON file")
    parser.add_argument("--limit", type=int, default=20, help="Max emails to list (default: 20)")
    args = parser.parse_args()

    with open(args.config, "r", encoding="utf-8") as f:
        config = json.load(f)

    pop = connect(config)
    try:
        count, _ = pop.stat()
        # List from most recent, going backwards
        start = max(1, count - args.limit + 1)

        emails = []
        for i in range(count, start - 1, -1):
            # Fetch only headers (top 0 lines of body)
            resp, header_lines, _ = pop.top(i, 0)
            raw = b"\r\n".join(header_lines)
            msg = email.message_from_bytes(raw)

            resp_list, msg_info, _ = pop.list(i)
            size = int(msg_info.decode().split()[1]) if msg_info else 0

            emails.append({
                "index": i,
                "size": size,
                "subject": decode_header_value(msg.get("Subject")),
                "from": decode_header_value(msg.get("From")),
                "date": msg.get("Date", ""),
            })

        result = {"total_messages": count, "listed": len(emails), "emails": emails}
        print(json.dumps(result, ensure_ascii=False, indent=2))
    finally:
        pop.quit()


if __name__ == "__main__":
    main()
