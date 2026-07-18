#!/usr/bin/env python3
"""Read a single email by UID from an IMAP folder."""

import argparse
import email
import email.header
import email.policy
import imaplib
import json
import sys


def connect(config):
    """Connect and login to the IMAP server."""
    host = config["host"]
    port = config.get("port", 993)
    if config.get("ssl", True):
        mail = imaplib.IMAP4_SSL(host, port)
    else:
        mail = imaplib.IMAP4(host, port)
    mail.login(config["user"], config["password"])
    return mail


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
    parser = argparse.ArgumentParser(description="Read an email by UID")
    parser.add_argument("--config", required=True, help="Path to config JSON file")
    parser.add_argument("--folder", default="INBOX", help="Folder name (default: INBOX)")
    parser.add_argument("--uid", required=True, help="Email UID")
    args = parser.parse_args()

    with open(args.config, "r", encoding="utf-8") as f:
        config = json.load(f)

    mail = connect(config)
    try:
        status, _ = mail.select(args.folder, readonly=True)
        if status != "OK":
            print(json.dumps({"error": f"Failed to select folder '{args.folder}'"}, ensure_ascii=False))
            sys.exit(1)

        status, data = mail.uid("fetch", args.uid, "(RFC822)")
        if status != "OK" or not data or data[0] is None:
            print(json.dumps({"error": f"Email UID {args.uid} not found"}, ensure_ascii=False))
            sys.exit(1)

        raw_email = data[0][1]
        msg = email.message_from_bytes(raw_email)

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
            "uid": args.uid,
            "subject": decode_header_value(msg.get("Subject")),
            "from": decode_header_value(msg.get("From")),
            "to": decode_header_value(msg.get("To")),
            "date": msg.get("Date", ""),
            "body": body,
            "attachments": attachments,
        }
        print(json.dumps(result, ensure_ascii=False, indent=2))
    finally:
        mail.logout()


if __name__ == "__main__":
    main()
