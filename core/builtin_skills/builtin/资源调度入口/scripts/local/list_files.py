#!/usr/bin/env python3
"""列举本地目录中的文件（支持 glob 模式匹配）。"""
import argparse, json, os, glob as globmod
from pathlib import Path
from datetime import datetime


def _validate_path(target, base_path):
    real = os.path.realpath(target)
    base = os.path.realpath(base_path)
    if not real.startswith(base + os.sep) and real != base:
        raise ValueError(f"路径 {target} 不在允许范围 {base_path} 内")
    return real


def main():
    parser = argparse.ArgumentParser(description="列举本地目录文件")
    parser.add_argument("--config", required=True, help="数据源配置 JSON 文件路径")
    parser.add_argument("--path", default=None, help="目录路径（默认使用配置中的 base_path）")
    parser.add_argument("--pattern", default="*", help="Glob 模式（默认 *）")
    parser.add_argument("--recursive", action="store_true", help="递归搜索子目录")
    args = parser.parse_args()

    with open(args.config) as f:
        config = json.load(f)

    base_path = config["base_path"]
    search_path = args.path if args.path is not None else base_path
    _validate_path(search_path, base_path)

    if args.recursive:
        full_pattern = os.path.join(search_path, "**", args.pattern)
        matches = globmod.glob(full_pattern, recursive=True)
    else:
        full_pattern = os.path.join(search_path, args.pattern)
        matches = globmod.glob(full_pattern)

    # 每条 match 单独再校验——glob 出来的可能是 symlink，指向 base_path
    # 之外。os.path.isfile() 跟随 symlink，仅看过 search_path 校验不够。
    base_real = os.path.realpath(base_path)

    def _under_base(fp: str) -> bool:
        real = os.path.realpath(fp)
        return real == base_real or real.startswith(base_real + os.sep)

    files = [m for m in sorted(matches) if os.path.isfile(m) and _under_base(m)]
    if not files:
        print("(无匹配文件)")
        return

    print(f"{'Path':<60} {'Size':>12} {'Modified'}")
    print("-" * 100)
    for fp in files:
        stat = os.stat(fp)
        mtime = datetime.fromtimestamp(stat.st_mtime).strftime("%Y-%m-%d %H:%M:%S")
        print(f"{fp:<60} {stat.st_size:>12} {mtime}")


if __name__ == "__main__":
    main()
