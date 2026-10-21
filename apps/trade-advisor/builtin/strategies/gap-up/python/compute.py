"""Raw daily gap and continuation; no I/O or assumed corporate-action coverage."""
import math

def analyze(bars, parameters):
    rows = sorted(bars, key=lambda b: b["date"])
    if len(rows) < 2:
        raise ValueError("至少需要2根真实日K")
    previous, current = rows[-2:]
    for value in (previous.get("close"), current.get("open"), current.get("close"), current.get("amount")):
        if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value <= 0:
            raise ValueError("价格或成交额缺失、停牌或无效")
    gap = (current["open"] / previous["close"] - 1) * 100
    low, high = parameters.get("minGapPct", 2), parameters.get("maxGapPct", 8)
    if low > high:
        raise ValueError("最小跳空不能大于最大跳空")
    matched = low <= gap <= high and current["close"] >= current["open"] and current["amount"] >= parameters.get("minAmount", 50000000)
    return {"code": current["code"], "action": "buy" if matched else "observe", "reason": "价格与成交额满足，仍须核对公司行动和实际资料时点" if matched else "跳空、承接或成交额未满足", "features": {"gapPct": gap, "amount": current["amount"], "continuationPct": (current["close"] / current["open"] - 1) * 100}}

