#!/usr/bin/env python3
"""列举 FTP/SFTP 远程目录中的文件。"""
import argparse
import json
import ftplib


def _list_ftp(config, path):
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
        lines = []
        ftp.retrlines(f"LIST {path}", lines.append)
        for line in lines:
            print(line)
    finally:
        ftp.quit()


def _list_sftp(config, path):
    import paramiko

    port = config.get("port", 22)
    transport = paramiko.Transport((config["host"], port))
    transport.connect(username=config["username"], password=config["password"])
    sftp = paramiko.SFTPClient.from_transport(transport)
    try:
        for attr in sftp.listdir_attr(path):
            size = attr.st_size if attr.st_size is not None else 0
            mtime = attr.st_mtime if attr.st_mtime is not None else 0
            from datetime import datetime

            mtime_str = datetime.fromtimestamp(mtime).strftime("%Y-%m-%d %H:%M:%S")
            print(f"{attr.filename:<50} {size:>12} {mtime_str}")
    finally:
        sftp.close()
        transport.close()


def main():
    parser = argparse.ArgumentParser(description="列举 FTP/SFTP 远程文件")
    parser.add_argument("--config", required=True, help="数据源配置 JSON 文件路径")
    parser.add_argument("--path", default=None, help="远程目录路径（默认使用配置中的 remote_dir）")
    args = parser.parse_args()

    with open(args.config) as f:
        config = json.load(f)

    path = args.path if args.path is not None else config.get("remote_dir", "/")
    protocol = config.get("protocol", "ftp").lower()

    if protocol == "sftp":
        _list_sftp(config, path)
    else:
        _list_ftp(config, path)


if __name__ == "__main__":
    main()
