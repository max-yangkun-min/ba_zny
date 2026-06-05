#!/usr/bin/env python3
"""List emails in an IMAP folder with optional search criteria."""

import argparse
import email
import email.header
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


def main():
    parser = argparse.ArgumentParser(description="List emails in an IMAP folder")
    parser.add_argument("--config", required=True, help="Path to config JSON file")
    parser.add_argument("--folder", default="INBOX", help="Folder name (default: INBOX)")
    parser.add_argument("--limit", type=int, default=20, help="Max emails to list (default: 20)")
    parser.add_argument("--since", default=None, help="Date string, e.g. '01-Apr-2026'")
    parser.add_argument("--from-addr", default=None, help="Filter by sender address")
    parser.add_argument("--subject", default=None, help="Filter by subject keyword")
    args = parser.parse_args()

    with open(args.config, "r", encoding="utf-8") as f:
        config = json.load(f)

    mail = connect(config)
    try:
        status, _ = mail.select(args.folder, readonly=True)
        if status != "OK":
            print(json.dumps({"error": f"Failed to select folder '{args.folder}'"}, ensure_ascii=False))
            sys.exit(1)

        # Build search criteria
        criteria = []
        if args.since:
            criteria.append(f'SINCE {args.since}')
        if args.from_addr:
            criteria.append(f'FROM "{args.from_addr}"')
        if args.subject:
            criteria.append(f'SUBJECT "{args.subject}"')

        search_str = " ".join(criteria) if criteria else "ALL"
        status, data = mail.uid("search", None, search_str)
        if status != "OK":
            print(json.dumps({"error": "Search failed"}, ensure_ascii=False))
            sys.exit(1)

        uids = data[0].split()
        # Take the most recent N
        uids = uids[-args.limit:]

        emails = []
        if uids:
            uid_list = b",".join(uids)
            status, msg_data = mail.uid("fetch", uid_list, "(BODY.PEEK[HEADER.FIELDS (SUBJECT FROM DATE)])")
            if status == "OK":
                for i in range(0, len(msg_data), 2):
                    if msg_data[i] is None:
                        continue
                    raw_header = msg_data[i][1] if isinstance(msg_data[i], tuple) else msg_data[i]
                    if isinstance(raw_header, bytes):
                        msg = email.message_from_bytes(raw_header)
                    else:
                        continue

                    # Extract UID from response
                    uid_str = uids[len(emails)].decode() if len(emails) < len(uids) else "?"

                    emails.append({
                        "uid": uid_str,
                        "subject": decode_header_value(msg.get("Subject")),
                        "from": decode_header_value(msg.get("From")),
                        "date": msg.get("Date", ""),
                    })

        result = {"folder": args.folder, "count": len(emails), "emails": emails}
        print(json.dumps(result, ensure_ascii=False, indent=2))
    finally:
        mail.logout()


if __name__ == "__main__":
    main()
