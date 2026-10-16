"""Isolated public-data adapters. No application or TDX credentials are passed here."""

import contextlib
import io
import json
import math
import socket
import sys


def fetch(key, p):
    socket.setdefaulttimeout(20)
    if key in {"daily", "calendar"}:
        import baostock as bs

        login = bs.login()
        if login.error_code != "0":
            raise ValueError("BaoStock连接失败")
        try:
            if key == "calendar":
                rs = bs.query_trade_dates(start_date=p["start"], end_date=p["end"])
            else:
                market = p["code"].split(".")[-1].lower()
                rs = bs.query_history_k_data_plus(
                    market + "." + p["code"][:6],
                    "date,code,open,high,low,close,preclose,volume,amount,tradestatus,isST",
                    p["start"],
                    p["end"],
                    frequency="d",
                    adjustflag="3",
                )
            rows = []
            while rs.error_code == "0" and rs.next():
                rows.append(dict(zip(rs.fields, rs.get_row_data())))
            if rs.error_code != "0":
                raise ValueError("BaoStock查询失败")
            if key == "calendar":
                return {
                    "data": sorted(
                        r["calendar_date"] for r in rows if r["is_trading_day"] == "1"
                    ),
                    "source": "BaoStock",
                }
            bars = []
            for row in rows:
                b = {
                    "date": row["date"],
                    "tradestatus": row["tradestatus"],
                    "isST": row["isST"],
                }
                for field in [
                    "open",
                    "high",
                    "low",
                    "close",
                    "preclose",
                    "volume",
                    "amount",
                ]:
                    b[field] = float(row[field]) if row[field] else None
                    if b[field] is not None and not math.isfinite(b[field]):
                        raise ValueError("BaoStock返回无效数值")
                if not all(
                    b[f] is not None and b[f] > 0
                    for f in ["open", "high", "low", "close"]
                ):
                    raise ValueError("历史价格缺失，不能填充")
                if (
                    b["volume"] is None
                    or b["volume"] < 0
                    or b["amount"] is None
                    or b["amount"] < 0
                    or b["high"] < max(b["open"], b["close"], b["low"])
                    or b["low"] > min(b["open"], b["close"])
                ):
                    raise ValueError("历史价格或量额字段不可信")
                bars.append(b)
            if not bars:
                raise ValueError("BaoStock请求区间无日K")
            return {
                "data": bars,
                "source": "BaoStock",
                "adjustment": "none",
                "units": {"volume": "股", "amount": "元", "price": "元"},
            }
        finally:
            bs.logout()
    import akshare as ak
    import requests

    original = requests.sessions.Session.request

    def bounded(self, method, url, **kwargs):
        kwargs.setdefault("timeout", 20)
        return original(self, method, url, **kwargs)

    requests.sessions.Session.request = bounded
    if key == "tencent":
        df = ak.stock_zh_a_hist_tx(
            symbol=p["code"].split(".")[-1].lower() + p["code"][:6],
            start_date=p["start"].replace("-", ""),
            end_date=p["end"].replace("-", ""),
            adjust="",
            timeout=20,
        )
        data = json.loads(df.to_json(orient="records", date_format="iso"))
        if not data:
            raise ValueError("腾讯请求区间无日K")
        for b in data:
            b["date"] = b["date"][:10]
        return {"data": data, "source": "腾讯证券", "adjustment": "none"}
    if key == "actions":
        df = ak.stock_dividend_cninfo(symbol=p["code"][:6])
        records = json.loads(
            df.to_json(orient="records", force_ascii=False, date_format="iso")
        )
        events, missing = [], []
        for r in records:
            event = {
                k: r.get(v)
                for k, v in {
                    "announced_at": "实施方案公告日期",
                    "ex_date": "除权日",
                    "record_date": "股权登记日",
                    "pay_date": "派息日",
                    "shares_available_date": "股份到账日",
                    "cash_per_10": "派息比例",
                    "bonus_per_10": "送股比例",
                    "transfer_per_10": "转增比例",
                    "description": "实施方案分红说明",
                }.items()
            }
            for f in [
                "announced_at",
                "ex_date",
                "record_date",
                "pay_date",
                "shares_available_date",
            ]:
                if event[f]:
                    event[f] = event[f][:10]
            if not event["ex_date"]:
                missing.append(
                    {
                        "reason": "公司行动记录缺少除权日",
                        "announced_at": event["announced_at"],
                    }
                )
            elif p["start"] <= event["ex_date"] <= p["end"]:
                events.append(event)
                if not event["announced_at"]:
                    missing.append(
                        {"reason": "缺少实施公告日期", "ex_date": event["ex_date"]}
                    )
        # Dividends are a supplement, not a certificate covering all rights issues/splits.
        return {
            "data": {
                "events": events,
                "verified": False,
                "reason": "巨潮分红补充资料；尚未核验全部配股、拆股及资料完整性",
            },
            "source": "巨潮资讯",
            "missing": missing,
            "record_count": len(records),
        }
    raise ValueError("未接入的历史数据能力")


if __name__ == "__main__":
    try:
        request = json.load(sys.stdin)
        with (
            contextlib.redirect_stdout(io.StringIO()),
            contextlib.redirect_stderr(io.StringIO()),
        ):
            result = fetch(request["key"], request["params"])
        print(
            json.dumps(
                {"ok": True, "result": result}, ensure_ascii=True, allow_nan=False
            )
        )
    except Exception:
        print(
            json.dumps(
                {"ok": False, "error": "免费历史数据读取失败或覆盖不足；请稍后重试"}
            )
        )
