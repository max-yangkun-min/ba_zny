"""MA20/MA60 and five-day versus twenty-day volume; no I/O."""
import math

def analyze(bars, parameters):
    rows = sorted(bars, key=lambda b: b["date"])
    if len(rows) < 60:
        raise ValueError("至少需要60根真实日K")
    for row in rows[-60:]:
        if any(isinstance(row.get(k), bool) or not isinstance(row.get(k), (int, float)) or not math.isfinite(row[k]) or row[k] <= 0 for k in ("close", "volume")):
            raise ValueError("日K价格或成交量缺失、停牌或无效")
    ma20 = sum(b["close"] for b in rows[-20:]) / 20
    ma60 = sum(b["close"] for b in rows[-60:]) / 60
    volume20 = sum(b["volume"] for b in rows[-20:]) / 20
    ratio = (sum(b["volume"] for b in rows[-5:]) / 5) / volume20
    distance = (rows[-1]["close"] / ma20 - 1) * 100
    matched = ma20 > ma60 and 0 <= distance <= parameters.get("pullbackPct", 5) and ratio <= parameters.get("volumeRatio", 0.8)
    return {"code": rows[-1]["code"], "action": "buy" if matched else "observe", "reason": "均线趋势、回踩距离与缩量均满足" if matched else "当前未同时满足均线趋势、距离和缩量", "features": {"ma20": ma20, "ma60": ma60, "distancePct": distance, "volumeRatio": ratio}}

