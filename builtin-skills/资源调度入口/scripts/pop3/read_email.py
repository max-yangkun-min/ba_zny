#!/usr/bin/env python3
"""Read a single email by index from a POP3 mailbox."""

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


def get_body(msg):
    """Extract text body from an email message."""
    if msg.is_multipart():
        text_plain = None
        text_html = None
        for part in msg.walk():
            content_type = part.get_content_type()
            if part.get("Content-Disposition") and "attachment" in str(part.get("Content-Disposition")):
                continue
            if content_type == "text/plain" and text_plain is None:
                charset = part.get_content_charset() or "utf-8"
                text_plain = part.get_payload(decode=True).decode(charset, errors="replace")
            elif content_type == "text/html" and text_html is None:
                charset = part.get_content_charset() or "utf-8"
                text_html = part.get_payload(decode=True).decode(charset, errors="replace")
        return text_plain or text_html or ""
    else:
        charset = msg.get_content_charset() or "utf-8"
        return msg.get_payload(decode=True).decode(charset, errors="replace")


def main():
    parser = argparse.ArgumentParser(description="Read a POP3 email by index")
    parser.add_argument("--config", required=True, help="Path to config JSON file")
    parser.add_argument("--index", required=True, type=int, help="Email index (1-based)")
    args = parser.parse_args()

    with open(args.config, "r", encoding="utf-8") as f:
        config = json.load(f)

    pop = connect(config)
    try:
        count, _ = pop.stat()
        if args.index < 1 or args.index > count:
            print(json.dumps({"error": f"Index {args.index} out of range (1-{count})"}, ensure_ascii=False))
            sys.exit(1)

        resp, lines, _ = pop.retr(args.index)
        raw = b"\r\n".join(lines)
        msg = email.message_from_bytes(raw)

        body = get_body(msg)

        # List attachments
        attachments = []
        if msg.is_multipart():
            for part in msg.walk():
                disposition = part.get("Content-Disposition")
                if disposition and "attachment" in str(disposition):
                    filename = part.get_filename()
                    if filename:
                        attachments.append(decode_header_value(filename))

        result = {
            "index": args.index,
            "subject": decode_header_value(msg.get("Subject")),
            "from": decode_header_value(msg.get("From")),
            "to": decode_header_value(msg.get("To")),
            "date": msg.get("Date", ""),
            "body": body,
            "attachments": attachments,
        }
        print(json.dumps(result, ensure_ascii=False, indent=2))
    finally:
        pop.quit()


if __name__ == "__main__":
    main()
