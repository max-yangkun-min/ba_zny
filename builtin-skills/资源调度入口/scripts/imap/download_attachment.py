#!/usr/bin/env python3
"""Download attachments from an email by UID."""

import argparse
import email
import email.header
import imaplib
import json
import os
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
    parser = argparse.ArgumentParser(description="Download attachments from an email")
    parser.add_argument("--config", required=True, help="Path to config JSON file")
    parser.add_argument("--folder", default="INBOX", help="Folder name (default: INBOX)")
    parser.add_argument("--uid", required=True, help="Email UID")
    parser.add_argument("--output-dir", default=".", help="Directory to save attachments (default: current dir)")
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

        os.makedirs(args.output_dir, exist_ok=True)

        saved = []
        for part in msg.walk():
            disposition = part.get("Content-Disposition")
            if disposition is None or "attachment" not in str(disposition):
                continue

            filename = part.get_filename()
            if filename:
                filename = decode_header_value(filename)
            else:
                filename = f"attachment_{len(saved) + 1}"

            # 邮件附件文件名可控（含 `../`、绝对路径、Windows 设备名等），
            # 直接 join output_dir 能写到目录外覆盖任意文件。先 basename
            # 拿到纯文件名再 join；写之前再 realpath 校验最终路径仍在
            # output_dir 下，跳过任何尝试越界的附件。
            safe_name = os.path.basename(filename) or f"attachment_{len(saved) + 1}"
            output_dir_real = os.path.realpath(args.output_dir)
            filepath = os.path.realpath(os.path.join(output_dir_real, safe_name))
            if not (filepath == output_dir_real or filepath.startswith(output_dir_real + os.sep)):
                # 兜底：basename 后理论上不会越界，万一 symlink 等姿势仍逃出去就跳过。
                continue

            payload = part.get_payload(decode=True)
            if payload:
                with open(filepath, "wb") as f:
                    f.write(payload)
                saved.append({"filename": safe_name, "path": filepath, "size": len(payload)})

        result = {"uid": args.uid, "attachments_saved": saved, "count": len(saved)}
        print(json.dumps(result, ensure_ascii=False, indent=2))
    finally:
        mail.logout()


if __name__ == "__main__":
    main()
