"""通达信 A 股行情契约。价格为元，成交量为股，成交额为元。"""

import datetime as dt
import math
import re

TZ = dt.timezone(dt.timedelta(hours=8))
CAPABILITIES = {
    "quote",
    "quotes",
    "daily",
    "minute",
    "calendar",
    "gainers",
    "daily_batch",
    "corporate_actions",
}


def market_code(code):
    raw = str(code).strip()
    if re.fullmatch(r"[012]\.\d{6}", raw):
        return raw[2:] + "." + {"0": "SZ", "1": "SH", "2": "BJ"}[raw[0]]
    if re.fullmatch(r"(sh|sz|bj)\d{6}", raw.lower()):
        return raw[2:] + "." + raw[:2].upper()
    if re.fullmatch(r"\d{6}\.(SH|SZ|BJ)", raw.upper()):
        return raw.upper()
    if not re.fullmatch(r"\d{6}", raw):
        raise ValueError("仅支持 A 股和境内指数代码")
    market = (
        "BJ"
        if raw.startswith(("4", "8", "92"))
        else "SH"
        if raw.startswith(("5", "6", "9"))
        else "SZ"
    )
    return raw + "." + market


def numeric(value, positive=False):
    n = float(value)
    if not math.isfinite(n) or (positive and n <= 0):
        raise ValueError("通达信行情字段无效")
    return n


def quote_time(date, clock):
    stamp = dt.datetime.strptime(
        str(date) + str(clock).zfill(6), "%Y%m%d%H%M%S"
    ).replace(tzinfo=TZ)
    age = (dt.datetime.now(TZ) - stamp).total_seconds()
    if not 0 <= age <= 12 * 86400:
        raise ValueError("通达信行情源时间无效")
    return stamp.strftime("%Y%m%d%H%M%S")


def parse_quotes(codes, snapshots, more, names):
    out = {}
    for code in codes:
        try:
            s, m = snapshots[code], more[code]
            last, prev = numeric(s["Now"], True), numeric(s["LastClose"], True)
            q = {
                "symbol": code[:6],
                "code": code[:6],
                "name": names.get(code) or code[:6],
                "last": last,
                "prev_close": prev,
                "open": numeric(s["Open"], True),
                "high": numeric(s["Max"], True),
                "low": numeric(s["Min"], True),
                "volume": numeric(s["Volume"]) * 100,
                "amount": numeric(s["Amount"]) * 10000,
                "change_pct": (last / prev - 1) * 100,
                "time": quote_time(m["HqDate"], s["RefreshTime"]),
                "source": "通达信",
                "src": "tdx",
            }
            if q["volume"] < 0 or q["amount"] < 0 or q["high"] < q["low"]:
                continue
            for field, key in [
                ("fHSL", "turnover"),
                ("fLianB", "vol_ratio"),
                ("Zsz", "mktcap_bn"),
            ]:
                q[key] = (
                    numeric(m[field]) / (10 if field == "Zsz" else 1)
                    if m.get(field) is not None
                    else None
                )
            out[code[:6]] = q
        except (KeyError, TypeError, ValueError):
            continue
    return out


def parse_bars(raw, minute=False):
    data = raw.get("Value", raw) if isinstance(raw, dict) else None
    fields = ["Date", "Open", "High", "Low", "Close", "Volume", "Amount"]
    if minute:
        fields.append("Time")
    if not isinstance(data, dict) or any(
        not isinstance(data.get(k), list) for k in fields
    ):
        raise ValueError("通达信 K 线字段不足")
    n = len(data["Date"])
    if not n or any(len(data[k]) != n for k in fields):
        raise ValueError("通达信 K 线长度不一致")
    out = []
    for i in range(n):
        date = dt.datetime.strptime(str(data["Date"][i]), "%Y%m%d").strftime("%Y-%m-%d")
        row = {"date": date, "source": "通达信", "src": "tdx"}
        for field in ["Open", "High", "Low", "Close", "Volume", "Amount"]:
            row[field.lower()] = numeric(
                data[field][i], field in ("Open", "High", "Low", "Close")
            )
        row["amount"] *= 10000
        if (
            row["volume"] < 0
            or row["amount"] < 0
            or row["high"] < max(row["open"], row["close"], row["low"])
            or row["low"] > min(row["open"], row["close"])
        ):
            raise ValueError("通达信 K 线价格或量额不可信")
        if minute:
            clock = dt.datetime.strptime(
                str(data["Time"][i]).zfill(6), "%H%M%S"
            ).strftime("%H:%M:%S")
            row["day"] = date + " " + clock
        out.append(row)
    return sorted(out, key=lambda r: r.get("day", r["date"]))


def sdk_quotes(tqs, codes, names=None):
    names = dict(names or {})
    # 成分批量报价已有名称；单只查询补基础信息，不依赖有缺项的混合市场批量基础信息。
    if len(codes) == 1 and codes[0] not in names:
        info = tqs.get_stock_info(codes[0]) or {}
        names[codes[0]] = info.get("Name")
    return parse_quotes(
        codes,
        tqs.get_market_snapshot_batch(codes) or {},
        tqs.get_more_info_batch(codes, ["HqDate", "fHSL", "fLianB", "Zsz"]) or {},
        names,
    )


def execute(tqs, key, p):
    if key == "corporate_actions":
        raw = tqs._clean(
            tqs._tdx().get_cw_data(
                market_code(p["code"]), tqs._time(p["start"]), tqs._time(p["end"])
            )
        )
        if not isinstance(raw, dict) or not all(
            isinstance(raw.get(k), list) for k in ("Date", "Value", "Type")
        ):
            raise ValueError("除权除息覆盖无法核实")
        if not len(raw["Date"]) == len(raw["Value"]) == len(raw["Type"]):
            raise ValueError("公司行动字段不完整")
        start, end = p["start"].replace("-", ""), p["end"].replace("-", "")
        events = []
        for date, kind, value in zip(raw["Date"], raw["Type"], raw["Value"]):
            date_key = re.sub(r"\D", "", str(date))[:8]
            parsed_date = dt.datetime.strptime(date_key, "%Y%m%d")
            if not isinstance(value, list) or len(value) < 4:
                raise ValueError("公司行动字段不完整")
            if start <= date_key <= end:
                events.append(
                    {
                        "date": parsed_date.strftime("%Y-%m-%d"),
                        "type": kind,
                        "values": value,
                    }
                )
        return {
            "events": events,
            "verified": True,
            "start": p["start"],
            "end": p["end"],
        }
    today = dt.datetime.now(TZ).strftime("%Y%m%d")
    if key in ("quote", "quotes"):
        codes = [market_code(c) for c in (p.get("codes") or [p["code"]])]
        names = {market_code(c): name for c, name in (p.get("names") or {}).items()}
        values = {}
        for start in range(0, len(codes), 200):
            values.update(sdk_quotes(tqs, codes[start : start + 200], names))
        if not values:
            raise ValueError("通达信报价不足")
        return values.get(codes[0][:6]) if key == "quote" else values
    if key == "daily_batch":
        out = {}
        for code in p.get("codes", []):
            try:
                out[str(code)[:6]] = execute(tqs, "daily", {**p, "code": code})
            except (ValueError, TypeError, KeyError):
                out[str(code)[:6]] = []
        return out
    if key in ("daily", "minute"):
        code = market_code(p["code"])
        minute = key == "minute"
        date = str(p.get("date") or "").replace("-", "")
        if minute and not date:
            raise ValueError("分钟行情必须指定日期")
        if date:
            dt.datetime.strptime(date, "%Y%m%d")
        start = date if minute else str(p.get("start") or "").replace("-", "")
        end = date if minute else str(p.get("end") or today).replace("-", "")
        count = -1 if (minute or start) else max(1, min(int(p.get("days", 60)), 1000))
        # 原生结果保留 Date/Time，避免 SDK 无 pandas 时丢掉时间，也不填充缺失分钟。
        raw = tqs._clean(
            tqs._tdx().get_his_dats(
                code,
                tqs._time(start),
                tqs._time(end),
                "1m" if minute else "1d",
                "none" if minute else p.get("adjust", "front"),
                count,
            )
        )
        bars = parse_bars(raw, minute)
        if minute:
            bars = [b for b in bars if b["date"].replace("-", "") == date]
        if not bars:
            raise ValueError("通达信指定日期无 K 线")
        return bars
    if key == "calendar":
        dates = tqs.get_trading_dates("SH", p.get("start", "20250101"), today)
        return sorted(
            {
                dt.datetime.strptime(str(d), "%Y%m%d").strftime("%Y-%m-%d")
                for d in dates or []
            }
        )
    if key == "gainers":
        limit = max(1, min(int(p.get("limit", 60)), 500))
        selected, start = [], 0
        while len(selected) < limit and start < 20000:
            ranks = tqs.get_domain_sorthq(
                domain=6, colname="ZAF", sorttype=1, wantnum=200, startxh=start
            )
            if hasattr(ranks, "to_dict"):
                ranks = ranks.to_dict("records")
            if isinstance(ranks, dict):
                ranks = [dict(zip(ranks, values)) for values in zip(*ranks.values())]
            if not isinstance(ranks, list) or not ranks:
                break
            for r in ranks:
                c, name = str(r.get("Code") or ""), str(r.get("Name") or "")
                if (
                    not re.fullmatch(r"\d{6}\.(SH|SZ|BJ)", c)
                    or not name
                    or "ST" in name.upper()
                ):
                    continue
                pct = numeric(r["ZAF"])
                ceiling = (
                    29.5
                    if c.endswith(".BJ")
                    else 19.5
                    if c.startswith(("30", "68"))
                    else 9.5
                )
                if pct < ceiling:
                    selected.append(r)
                if len(selected) == limit:
                    break
            start += len(ranks)
            if len(ranks) < 200:
                break
        codes = [r["Code"] for r in selected]
        quotes = (
            sdk_quotes(tqs, codes, {r["Code"]: r["Name"] for r in selected})
            if codes
            else {}
        )
        return [
            {
                **q,
                "pct": q["change_pct"],
                "main_inflow": None,
                "main_inflow_pct": None,
                "industry": "",
                "pb": None,
            }
            for c in codes
            if (q := quotes.get(c[:6]))
        ]
    raise ValueError("未知 A 股行情能力")
