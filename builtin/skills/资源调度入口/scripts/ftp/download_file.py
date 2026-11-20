#!/usr/bin/env python3
"""下载 FTP/SFTP 远程文件到本地。"""
import argparse
import json
import ftplib


def _download_ftp(config, path, output):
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
        with open(output, "wb") as f:
            ftp.retrbinary(f"RETR {path}", f.write)
    finally:
        ftp.quit()


def _download_sftp(config, path, output):
    import paramiko

    port = config.get("port", 22)
    transport = paramiko.Transport((config["host"], port))
    transport.connect(username=config["username"], password=config["password"])
    sftp = paramiko.SFTPClient.from_transport(transport)
    try:
        sftp.get(path, output)
    finally:
        sftp.close()
        transport.close()


def main():
    parser = argparse.ArgumentParser(description="下载 FTP/SFTP 远程文件")
    parser.add_argument("--config", required=True, help="数据源配置 JSON 文件路径")
    parser.add_argument("--path", required=True, help="远程文件路径")
    parser.add_argument("--output", required=True, help="本地保存路径")
    args = parser.parse_args()

    with open(args.config) as f:
        config = json.load(f)

    protocol = config.get("protocol", "ftp").lower()

    if protocol == "sftp":
        _download_sftp(config, args.path, args.output)
    else:
        _download_ftp(config, args.path, args.output)

    print(f"已下载: {args.path} -> {args.output}")


if __name__ == "__main__":
    main()
