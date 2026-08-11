#!/usr/bin/env python3
"""在本地文件中搜索匹配正则表达式的内容。"""
import argparse, json, os, re
import glob as globmod


def _validate_path(target, base_path):
    real = os.path.realpath(target)
    base = os.path.realpath(base_path)
    if not real.startswith(base + os.sep) and real != base:
        raise ValueError(f"路径 {target} 不在允许范围 {base_path} 内")
    return real


def main():
    parser = argparse.ArgumentParser(description="搜索本地文件内容")
    parser.add_argument("--config", required=True, help="数据源配置 JSON 文件路径")
    parser.add_argument("--pattern", required=True, help="搜索正则表达式")
    parser.add_argument("--path", default=None, help="搜索目录（默认使用配置中的 base_path）")
    parser.add_argument("--glob", default="*", dest="file_glob", help="文件 Glob 模式（如 *.csv）")
    args = parser.parse_args()

    with open(args.config) as f:
        config = json.load(f)

    base_path = config["base_path"]
    search_path = args.path if args.path is not None else base_path
    _validate_path(search_path, base_path)

    encoding = config.get("encoding", "utf-8")
    regex = re.compile(args.pattern)

    full_pattern = os.path.join(search_path, "**", args.file_glob)
    files = sorted(f for f in globmod.glob(full_pattern, recursive=True) if os.path.isfile(f))

    base_real = os.path.realpath(base_path)

    def _under_base(fp: str) -> bool:
        """每条 match 单独再校验——glob 出来的可能是 symlink，
        指向 base_path 之外。os.path.isfile() 跟随 symlink，仅看
        过 search_path 校验不够。"""
        real = os.path.realpath(fp)
        return real == base_real or real.startswith(base_real + os.sep)

    match_count = 0
    for fp in files:
        if not _under_base(fp):
            # symlink 跳出 base_path 的文件直接跳过，避免读到允许范围外
            continue
        try:
            with open(fp, "r", encoding=encoding, errors="replace") as fh:
                for lineno, line in enumerate(fh, 1):
                    if regex.search(line):
                        print(f"{fp}:{lineno}:{line.rstrip()}")
                        match_count += 1
        except (OSError, UnicodeDecodeError):
            continue

    if match_count == 0:
        print("(无匹配结果)")


if __name__ == "__main__":
    main()
