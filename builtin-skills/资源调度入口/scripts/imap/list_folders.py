#!/usr/bin/env python3
"""List all folders (mailboxes) in an IMAP account."""

import argparse
import imaplib
import json
import re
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


def main():
    parser = argparse.ArgumentParser(description="List IMAP mailbox folders")
    parser.add_argument("--config", required=True, help="Path to config JSON file")
    args = parser.parse_args()

    with open(args.config, "r", encoding="utf-8") as f:
        config = json.load(f)

    mail = connect(config)
    try:
        status, folder_data = mail.list()
        if status != "OK":
            print(json.dumps({"error": "Failed to list folders"}, ensure_ascii=False))
            sys.exit(1)

        folders = []
        for item in folder_data:
            if item is None:
                continue
            decoded = item.decode("utf-8", errors="replace") if isinstance(item, bytes) else str(item)
            # Parse folder name from IMAP LIST response: (\\flags) "delimiter" "name"
            match = re.match(r'\(.*?\)\s+"(.*)"\s+"?(.*?)"?\s*$', decoded)
            if match:
                folders.append(match.group(2))
            else:
                # Fallback: take last part
                parts = decoded.rsplit('"', 2)
                if len(parts) >= 2:
                    folders.append(parts[-2])
                else:
                    folders.append(decoded.strip())

        result = {"folders": folders, "count": len(folders)}
        print(json.dumps(result, ensure_ascii=False, indent=2))
    finally:
        mail.logout()


if __name__ == "__main__":
    main()
