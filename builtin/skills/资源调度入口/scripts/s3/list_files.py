#!/usr/bin/env python3
"""列举 S3/MinIO Bucket 中指定前缀下的文件。"""
import argparse
import json
import boto3


def main():
    parser = argparse.ArgumentParser(description="列举 S3 Bucket 文件")
    parser.add_argument("--config", required=True, help="数据源配置 JSON 文件路径")
    parser.add_argument("--prefix", default=None, help="对象前缀（覆盖配置中的 prefix）")
    parser.add_argument("--max-keys", type=int, default=100, help="最大返回数量（默认 100）")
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

    prefix = args.prefix if args.prefix is not None else config.get("prefix", "")
    params = {"Bucket": config["bucket"], "Prefix": prefix, "MaxKeys": args.max_keys}

    resp = s3.list_objects_v2(**params)
    contents = resp.get("Contents", [])
    if not contents:
        print("(无文件)")
        return

    print(f"{'Key':<60} {'Size':>12} {'LastModified'}")
    print("-" * 100)
    for obj in contents:
        print(f"{obj['Key']:<60} {obj['Size']:>12} {obj['LastModified']}")


if __name__ == "__main__":
    main()
