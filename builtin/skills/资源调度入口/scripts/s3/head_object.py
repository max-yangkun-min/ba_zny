#!/usr/bin/env python3
"""查看 S3 对象的元信息。"""
import argparse
import json
import boto3


def main():
    parser = argparse.ArgumentParser(description="查看 S3 对象元信息")
    parser.add_argument("--config", required=True, help="数据源配置 JSON 文件路径")
    parser.add_argument("--key", required=True, help="对象 Key")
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

    resp = s3.head_object(Bucket=config["bucket"], Key=args.key)
    print(f"Content-Type:  {resp.get('ContentType', 'N/A')}")
    print(f"Content-Length: {resp.get('ContentLength', 'N/A')}")
    print(f"Last-Modified:  {resp.get('LastModified', 'N/A')}")
    print(f"ETag:           {resp.get('ETag', 'N/A')}")


if __name__ == "__main__":
    main()
