#!/usr/bin/env python3
"""手动准备运营分析材料：python scripts/ops_analytics_prepare.py <workspace> [output]"""

from __future__ import annotations

import argparse
from pathlib import Path

from blade_agent.host.operations_analytics import prepare_workspace


def main() -> None:
    parser = argparse.ArgumentParser(description="准备运营分析筛选与启发式扫描工作区")
    parser.add_argument("workspace", type=Path, help="包含 <session>/.blade/history 的 workspace")
    parser.add_argument("output", type=Path, nargs="?", help="输出目录，默认 <workspace>/operations-analytics")
    args = parser.parse_args()
    output = args.output or args.workspace / "operations-analytics"
    result = prepare_workspace(args.workspace, output)
    print(f"全部会话: {result.total_sessions}")
    print(f"保留会话: {result.selected_sessions}")
    print(f"保留记录: {result.selected_records}")
    print(f"失败信号: {sum(len(scan.failures) for scan in result.scans)}")
    print(f"输出目录: {result.output_workspace}")
    if result.skipped_legacy_sessions:
        print("跳过 legacy: " + ", ".join(result.skipped_legacy_sessions))
    if result.skipped_missing_history:
        print("跳过文件缺失: " + ", ".join(result.skipped_missing_history))
    if result.skipped_parse_errors:
        print("跳过解析失败: " + ", ".join(result.skipped_parse_errors))


if __name__ == "__main__":
    main()
