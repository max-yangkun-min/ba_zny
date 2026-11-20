#!/usr/bin/env python3
"""预览 S3 对象的文本内容。"""
import argparse
import json
import boto3


def main():
    parser = argparse.ArgumentParser(description="预览 S3 对象内容")
    parser.add_argument("--config", required=True, help="数据源配置 JSON 文件路径")
    parser.add_argument("--key", required=True, help="对象 Key")
    parser.add_argument("--lines", type=int, default=50, help="显示行数（默认 50）")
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

    resp = s3.get_object(Bucket=config["bucket"], Key=args.key)
    body = resp["Body"].read().decode("utf-8", errors="replace")
    for i, line in enumerate(body.splitlines()):
        if i >= args.lines:
            break
        print(line)


if __name__ == "__main__":
    main()
