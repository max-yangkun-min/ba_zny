#!/usr/bin/env python3
"""下载 S3 对象到本地文件。"""
import argparse
import json
import boto3


def main():
    parser = argparse.ArgumentParser(description="下载 S3 对象")
    parser.add_argument("--config", required=True, help="数据源配置 JSON 文件路径")
    parser.add_argument("--key", required=True, help="对象 Key")
    parser.add_argument("--output", required=True, help="本地保存路径")
    args = parser.parse_args()

    with open(args.config) as f:
        config = json.load(f)

    session = boto3.Session(
        aws_access_key_id=config["access_key_id"],
        aws_secret_access_key=config["secret_access_key"],
        region_name=config.get("region", "us-east-1"),
    )
    s3 = session.client(
        "s3",
        endpoint_url=config.get("endpoint"),
        verify=config.get("ssl_verify", True),
    )

    s3.download_file(config["bucket"], args.key, args.output)
    print(f"已下载: s3://{config['bucket']}/{args.key} -> {args.output}")


if __name__ == "__main__":
    main()
