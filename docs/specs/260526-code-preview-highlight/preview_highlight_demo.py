#!/usr/bin/env python3
"""右侧代码预览高亮测试脚本。

用途：打开此文件时，预览面板应能高亮注释、字符串、关键字、类型、数字和 JSON 风格字典。
运行：python3 preview_highlight_demo.py --owner 财务部 --amount 128500.75
"""

from __future__ import annotations

import argparse
import json
from dataclasses import dataclass, asdict
from datetime import date
from decimal import Decimal
from enum import StrEnum
from pathlib import Path
from typing import Iterable


class RiskLevel(StrEnum):
    """业务风险等级。"""

    LOW = "低"
    MEDIUM = "中"
    HIGH = "高"


@dataclass(frozen=True)
class InvoiceCheckResult:
    owner: str
    amount: Decimal
    invoice_date: date
    risk_level: RiskLevel
    reasons: list[str]

    @property
    def approved(self) -> bool:
        return self.risk_level is not RiskLevel.HIGH


def parse_amount(raw_amount: str) -> Decimal:
    """把命令行金额转换成 Decimal，避免浮点误差。"""
    try:
        amount = Decimal(raw_amount)
    except Exception as exc:  # noqa: BLE001 - 测试脚本保留宽泛异常，便于展示高亮
        raise argparse.ArgumentTypeError(f"金额格式不正确: {raw_amount}") from exc

    if amount <= 0:
        raise argparse.ArgumentTypeError("金额必须大于 0")
    return amount


def evaluate_invoice(owner: str, amount: Decimal, keywords: Iterable[str]) -> InvoiceCheckResult:
    reasons: list[str] = []

    if amount >= Decimal("100000"):
        reasons.append("金额超过 10 万，需要主管复核")

    if any(word in owner for word in keywords):
        reasons.append("命中敏感主体关键词")

    match len(reasons):
        case 0:
            risk_level = RiskLevel.LOW
        case 1:
            risk_level = RiskLevel.MEDIUM
        case _:
            risk_level = RiskLevel.HIGH

    return InvoiceCheckResult(
        owner=owner,
        amount=amount,
        invoice_date=date.today(),
        risk_level=risk_level,
        reasons=reasons or ["未发现明显风险"],
    )


def save_report(result: InvoiceCheckResult, output_path: Path) -> None:
    payload = {
        **asdict(result),
        "amount": str(result.amount),
        "invoice_date": result.invoice_date.isoformat(),
        "risk_level": result.risk_level.value,
        "approved": result.approved,
    }
    output_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")


def main() -> int:
    parser = argparse.ArgumentParser(description="发票风险预览高亮测试脚本")
    parser.add_argument("--owner", default="星河智能科技有限公司", help="发票主体名称")
    parser.add_argument("--amount", type=parse_amount, default=Decimal("128500.75"), help="发票金额")
    parser.add_argument("--output", type=Path, default=Path("invoice_check_result.json"), help="输出报告路径")
    args = parser.parse_args()

    result = evaluate_invoice(
        owner=args.owner,
        amount=args.amount,
        keywords=("关联方", "高风险", "异常"),
    )
    save_report(result, args.output)

    status = "通过" if result.approved else "需复核"
    print(f"检查完成：{status}，风险等级：{result.risk_level.value}，报告：{args.output}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
