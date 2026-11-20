#!/usr/bin/env python3
"""预览 FTP/SFTP 远程文件的文本内容。"""
import argparse
import json
import ftplib
import io


def _read_ftp(config, path, lines):
    port = config.get("port", 21)
    if config.get("tls"):
        ftp = ftplib.FTP_TLS()
    else:
        ftp = ftplib.FTP()
    ftp.connect(config["host"], port)
    ftp.login(config["username"], config["password"])
    if config.get("tls"):
        ftp.prot_p()
    try:
        buf = io.BytesIO()
        ftp.retrbinary(f"RETR {path}", buf.write)
        buf.seek(0)
        text = buf.read().decode("utf-8", errors="replace")
        for i, line in enumerate(text.splitlines()):
            if i >= lines:
                break
            print(line)
    finally:
        ftp.quit()


def _read_sftp(config, path, lines):
    import paramiko

    port = config.get("port", 22)
    transport = paramiko.Transport((config["host"], port))
    transport.connect(username=config["username"], password=config["password"])
    sftp = paramiko.SFTPClient.from_transport(transport)
    try:
        with sftp.open(path, "r") as f:
            for i, line in enumerate(f):
                if i >= lines:
                    break
                print(line.rstrip("\n").rstrip("\r"))
    finally:
        sftp.close()
        transport.close()


def main():
    parser = argparse.ArgumentParser(description="预览 FTP/SFTP 远程文件内容")
    parser.add_argument("--config", required=True, help="数据源配置 JSON 文件路径")
    parser.add_argument("--path", required=True, help="远程文件路径")
    parser.add_argument("--lines", type=int, default=50, help="显示行数（默认 50）")
    args = parser.parse_args()

    with open(args.config) as f:
        config = json.load(f)

    protocol = config.get("protocol", "ftp").lower()

    if protocol == "sftp":
        _read_sftp(config, args.path, args.lines)
    else:
        _read_ftp(config, args.path, args.lines)


if __name__ == "__main__":
    main()
