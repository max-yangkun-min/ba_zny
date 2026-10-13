#!/usr/bin/env python3
"""Read-only, stdlib-only source probes. Pipe this file to remote python3; never writes files.
python3 scripts/probe_sources.py --rounds 3 --timeout 6 > .verify/sources-local.json
Transport success is separate from complete/dated usable data. No response bodies or tokens logged.
"""

import argparse
import concurrent.futures
import datetime as dt
import json
import re
import time
import urllib.request
import urllib.error

TZ = dt.timezone(dt.timedelta(hours=8))
UA = {"User-Agent": "Mozilla/5.0", "Referer": "https://finance.sina.com.cn/"}


def specs():
    s = []

    def add(name, url, kind, fields=(), path="", date=None):
        s.append(
            dict(
                name=name, url=url, kind=kind, fields=list(fields), path=path, date=date
            )
        )

    add("腾讯/报价", "https://qt.gtimg.cn/q=sh600519", "tencent")
    add("腾讯/美股指数", "https://qt.gtimg.cn/q=usDJI", "tencent")
    add("腾讯/港股指数", "https://qt.gtimg.cn/q=hkHSI", "tencent")
    add("腾讯/期货商品", "https://qt.gtimg.cn/q=hf_CL,hf_GC,hf_HG", "futures")
    add("腾讯/搜索", "https://smartbox.gtimg.cn/s3/?q=maotai&t=all", "search")
    add("新浪/报价", "https://hq.sinajs.cn/list=sh600519", "sina")
    for host in (
        "https://proxy.finance.qq.com/ifzqgtimg",
        "https://ifzq.gtimg.cn",
        "http://ifzq.gtimg.cn",
    ):
        add(
            "腾讯/日K/" + host,
            host + "/appstock/app/fqkline/get?param=sh600519,day,,,30,qfq",
            "qqk",
        )
        add(
            "腾讯/分时/" + host,
            host + "/appstock/app/minute/query?code=sh600519",
            "qqminute",
        )
    for host in (
        "https://quotes.sina.cn/cn/api/json_v2.php/CN_MarketDataService.getKLineData",
        "http://money.finance.sina.com.cn/quotes_service/api/json_v2.php/CN_MarketData.getKLineData",
    ):
        for scale, label in ((1, "分钟K"), (240, "日K")):
            add(
                "新浪/" + label + "/" + host,
                host + f"?symbol=sh600519&scale={scale}&ma=no&datalen=30",
                "json",
                ("day", "open", "close", "high", "low", "volume"),
                date="day",
            )
    for host in (
        "push2delay.eastmoney.com",
        "push2.eastmoney.com",
        "push2his.eastmoney.com",
    ):
        for kind, fs, fields in (
            ("涨幅榜", "m:0+t:6,m:1+t:2", "f12,f14,f2,f3,f6,f62,f8,f10,f184"),
            ("行业资金", "m:90+t:2", "f12,f14,f2,f3,f62"),
            ("概念资金", "m:90+t:3", "f12,f14,f3,f62"),
        ):
            add(
                "东财/" + kind + "/" + host,
                f"http://{host}/api/qt/clist/get?fid=f3&po=1&pz=10&pn=1&np=1&fs={fs}&fields={fields}",
                "json",
                fields.split(","),
                "data.diff",
            )
    for entry in list(s):
        if entry["url"].startswith("http://push2"):
            copy = dict(entry)
            copy["url"] = copy["url"].replace("http://", "https://", 1)
            copy["name"] += " /HTTPS"
            s.append(copy)
    add(
        "新浪/涨幅榜",
        "https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/Market_Center.getHQNodeData?page=1&num=10&sort=changepercent&asc=0&node=hs_a&symbol=",
        "json",
        ("code", "name", "trade", "changepercent"),
    )
    for secid in ("171.US10Y", "100.UDI"):
        add(
            "东财/海外报价/" + secid,
            "http://push2delay.eastmoney.com/api/qt/stock/get?secid="
            + secid
            + "&fields=f43,f58,f170",
            "json",
            ("f43", "f58", "f170"),
            "data",
        )
    for date in ("20260930", "20260929"):
        add(
            "东财/涨停池/" + date,
            "https://push2ex.eastmoney.com/getTopicZTPool?ut=7eea3edcaed734bea9cbfc24409ed989&dpt=wz.ztzt&Pageindex=0&pagesize=500&sort=fbt%3Aasc&date="
            + date,
            "pool",
            ("c", "n", "p"),
            "data.pool",
            date,
        )
    for report, fields, date in (
        (
            "RPT_MUTUAL_DEAL_HISTORY",
            ("TRADE_DATE", "NET_DEAL_AMT", "BUY_AMOUNT", "SELL_AMOUNT"),
            "TRADE_DATE",
        ),
        (
            "RPT_DAILYBILLBOARD_DETAILS",
            ("TRADE_DATE", "SECURITY_CODE", "NET_DEAL_AMT"),
            "TRADE_DATE",
        ),
        (
            "RPT_IMP_INTRESTRATEN",
            ("REPORT_DATE", "REPORT_PERIOD", "IR_RATE"),
            "REPORT_DATE",
        ),
    ):
        add(
            "东财/" + report,
            "https://datacenter-web.eastmoney.com/api/data/v1/get?reportName="
            + report
            + "&columns=ALL&pageSize=10&pageNumber=1&sortColumns="
            + date
            + "&sortTypes=-1",
            "json",
            fields,
            "result.data",
            date,
        )
    for code in ("688981", "601318", "603323", "300077"):
        secid = ("0." if code.startswith("3") else "1.") + code
        add(
            "东财/个股日资金/" + code,
            "https://push2.eastmoney.com/api/qt/stock/fflow/kline/get?lmt=3&klt=101&secid="
            + secid
            + "&fields1=f1,f2,f3,f7&fields2=f51,f52,f53,f54,f55,f56",
            "fund",
            ("date", "main_net", "small_net", "medium_net", "large_net", "super_net"),
        )
    add(
        "东财/公告",
        "https://np-anotice-stock.eastmoney.com/api/security/ann?sr=-1&page_size=10&page_index=1&ann_type=A&client_source=web",
        "json",
        ("title", "notice_date"),
        "data.list",
        "notice_date",
    )
    add(
        "东财/快讯",
        "https://np-weblist.eastmoney.com/comm/web/getFastNewsList?client=web&biz=web_724&fastColumn=102&pageSize=10",
        "json",
        ("title", "updateTime"),
        "data.fastNewsList",
        "updateTime",
    )
    add(
        "新浪/快讯",
        "https://zhibo.sina.com.cn/api/zhibo/feed?page=1&page_size=10&zhibo_id=152",
        "json",
        ("rich_text", "create_time"),
        "result.data.feed.list",
        "create_time",
    )
    add(
        "新浪/滚动新闻",
        "https://feed.mix.sina.com.cn/api/roll/get?pageid=153&lid=2516&num=10&page=1",
        "json",
        ("title", "ctime"),
        "result.data",
        "ctime",
    )
    add(
        "新浪/行业字典（非选股范围）",
        "https://vip.stock.finance.sina.com.cn/q/view/newSinaHy.php",
        "legacy_catalog",
    )
    add(
        "新浪/概念字典（非选股范围）",
        "https://vip.stock.finance.sina.com.cn/q/view/newFLJK.php?param=class",
        "legacy_catalog",
    )
    add(
        "新浪/汇率",
        "https://vip.stock.finance.sina.com.cn/forex/api/jsonp.php/var%20_x=/NewForexService.getDayKLine?symbol=fx_susdcny",
        "forex",
    )
    add("同花顺/行业目录", "https://q.10jqka.com.cn/thshy/", "catalog")
    for code in ("881155", "881121", "881159"):
        add(
            "同花顺/成分/" + code,
            "https://q.10jqka.com.cn/thshy/detail/code/" + code + "/",
            "members",
        )
    # 已切换的 A 股行情接口不再作为生产健康来源探测。
    return [
        v
        for v in s
        if v["kind"] not in ("qqk", "qqminute", "sina")
        and v["name"] != "腾讯/报价"
        and not v["name"].startswith(
            ("新浪/日K", "新浪/分钟K", "新浪/涨幅榜", "东财/涨幅榜")
        )
    ]


def timestamp(value):
    if value is None:
        return None
    v = str(value)
    try:
        if re.fullmatch(r"\d{10}(\.\d+)?", v):
            return dt.datetime.fromtimestamp(float(v), TZ)
        if re.fullmatch(r"\d{13}", v):
            return dt.datetime.fromtimestamp(int(v) / 1000, TZ)
        for fmt in (
            "%Y%m%d%H%M%S",
            "%Y%m%d",
            "%Y-%m-%d %H:%M:%S",
            "%Y/%m/%d %H:%M:%S",
            "%Y-%m-%d %H:%M",
            "%Y-%m-%d",
        ):
            try:
                return dt.datetime.strptime(v, fmt).replace(tzinfo=TZ)
            except ValueError:
                pass
    except (ValueError, OverflowError):
        pass
    return None


def validate(spec, text):
    kind = spec["kind"]
    stamp = None
    complete = 0
    count = 0
    reason = None
    if kind == "tencent":
        rows = [r.split("~") for r in re.findall(r'="([^"]+)"', text)]
        vals = []
        for r in rows:
            vals.extend(
                [
                    len(r) > 30,
                    len(r) > 4 and r[3] not in ("", "0", "-"),
                    len(r) > 30 and bool(timestamp(r[30])),
                ]
            )
        count = len(rows)
        complete = sum(vals) / len(vals) if vals else 0
        stamp = rows[0][30] if rows and len(rows[0]) > 30 else None
    elif kind == "futures":
        rows = [r.split(",") for r in re.findall(r"=\"([^\"]+)\"", text)]
        count = len(rows)
        complete = (
            sum(len(r) >= 13 and r[0] not in ("", "0", "-") for r in rows) / count
            if count
            else 0
        )
        dates = re.findall(r"\d{4}-\d{2}-\d{2}", text)
        stamp = max(dates) if dates else None
    elif kind == "fund":
        rows = (json.loads(text).get("data") or {}).get("klines") or []
        count = len(rows)
        parts = [str(r).split(",") for r in rows]
        complete = (
            sum(
                len(r) >= 6
                and bool(timestamp(r[0]))
                and all(re.fullmatch(r"-?\d+(?:\.\d+)?", v) for v in r[1:6])
                for r in parts
            )
            / count
            if count
            else 0
        )
        stamp = parts[-1][0] if parts else None
    elif kind == "sina":
        r = text.split('="')[-1].split('"')[0].split(",")
        count = int(len(r) > 31)
        complete = (
            sum(
                [
                    len(r) > 31,
                    len(r) > 3 and r[3] not in ("", "0", "-"),
                    len(r) > 31 and bool(timestamp(r[30] + " " + r[31])),
                ]
            )
            / 3
        )
        stamp = r[30] + " " + r[31] if len(r) > 31 else None
    elif kind in ("catalog", "members"):
        count = (
            len(re.findall(r"/thshy/detail/code/\d+", text))
            if kind == "catalog"
            else len(
                set(
                    re.findall(
                        r"(?:stockpage\.10jqka|stock\.10jqka)\.com\.cn/(\d{6})", text
                    )
                )
            )
        )
        complete = float(count > 0)
        if kind == "members":
            m = re.search(r"page_info[^>]*>\s*(\d+)/(\d+)", text)
            if m and int(m[2]) > 1:
                reason = "分页不完整"
                complete = 0
    elif kind == "legacy_catalog":
        count = len(re.findall(r"[\u4e00-\u9fff]+", text))
        complete = float(count > 0 and len(text) > 1000)
    elif kind in ("search", "forex"):
        count = (
            len(re.findall(r"\d{6}", text))
            if kind == "search"
            else len(text.split("|")) - 1
        )
        complete = float(count > 0)
        if kind == "forex":
            dates = re.findall(r"\d{4}-\d{2}-\d{2}", text)
            stamp = max(dates) if dates else None
    else:
        data = json.loads(text)
        if kind == "qqk":
            d = (data.get("data") or {}).get("sh600519") or {}
            rows = d.get("qfqday") or d.get("day") or []
            count = len(rows)
            complete = (
                sum(
                    len(r) >= 6 and all(x not in (None, "", "-") for x in r[:6])
                    for r in rows
                )
                / count
                if count
                else 0
            )
            stamp = rows[-1][0] if rows else None
        elif kind == "qqminute":
            d = (data.get("data") or {}).get("sh600519") or {}
            rows = (d.get("data") or {}).get("data") or []
            count = len(rows)
            complete = sum(len(r.split()) >= 4 for r in rows) / count if count else 0
            stamp = (d.get("data") or {}).get("date")
        else:
            rows = data
            for key in spec["path"].split(".") if spec["path"] else []:
                rows = rows.get(key) if isinstance(rows, dict) else None
            if isinstance(rows, dict):
                rows = (
                    [rows]
                    if all(k in rows for k in spec["fields"])
                    else list(rows.values())
                )
            rows = rows if isinstance(rows, list) else []
            count = len(rows)
            fields = spec["fields"]
            complete = (
                sum(
                    sum(r.get(k) not in (None, "", "-") for k in fields)
                    for r in rows
                    if isinstance(r, dict)
                )
                / (count * len(fields))
                if count and fields
                else 0
            )
            if kind == "pool":
                stamp = (data.get("data") or {}).get("qdate")
                if str(stamp) != spec["date"]:
                    reason = "请求日与返回qdate不一致"
                    complete = 0
            elif rows and spec["date"]:
                stamp = max(str(r.get(spec["date"]) or "") for r in rows)
    parsed = timestamp(stamp)
    age = round(time.time() - parsed.timestamp(), 1) if parsed else None
    usable = (
        count > 0
        and complete == 1
        and not reason
        and (age is None or 0 <= age <= 12 * 86400)
    )
    return dict(
        usable=usable,
        rows=count,
        field_completeness=round(complete, 4),
        source_time=stamp,
        age_seconds=age,
        reason=reason or ("缺值/空数据/过期" if not usable else None),
        timestamp_verified=parsed is not None,
    )


def probe(spec, timeout):
    start = time.monotonic()
    out = {"http_status": None, "usable": False, "field_completeness": 0}
    try:
        with urllib.request.urlopen(
            urllib.request.Request(spec["url"], headers=UA), timeout=timeout
        ) as r:
            out["http_status"] = r.status
            raw = r.read(3000000)
        text = raw.decode(
            "gbk"
            if spec["kind"]
            in (
                "tencent",
                "sina",
                "catalog",
                "members",
                "search",
                "forex",
                "legacy_catalog",
            )
            else "utf-8",
            errors="replace",
        )
        out["bytes"] = len(raw)
        out["anti_bot"] = bool(
            re.search(r"captcha|验证码|访问频繁|人机验证|访问受限", text, re.I)
        )
        out.update(validate(spec, text))
        if out["anti_bot"]:
            out["usable"] = False
            out["reason"] = "反爬/验证码"
    except urllib.error.HTTPError as e:
        out.update(
            http_status=e.code,
            reason="HTTP错误",
            anti_bot=e.code in (401, 403, 429, 501),
        )
    except Exception as e:
        out.update(reason=type(e).__name__, anti_bot=False)
    out["latency_ms"] = round((time.monotonic() - start) * 1000, 1)
    return out


def run(rounds=3, timeout=6):
    sources = specs()

    def one(s):
        attempts = []
        for i in range(rounds):
            attempts.append(probe(s, timeout))
            if i + 1 < rounds:
                time.sleep(0.3)
        return dict(
            **s,
            attempts=attempts,
            success_rate=sum(a["usable"] for a in attempts) / rounds,
            transport_success_rate=sum(a["http_status"] == 200 for a in attempts)
            / rounds,
            mean_latency_ms=round(sum(a["latency_ms"] for a in attempts) / rounds, 1),
            field_completeness=sum(a["field_completeness"] for a in attempts) / rounds,
        )

    # Historical pool targets follow the source's actual last two trading dates, not calendar days.
    try:
        from tdx_provider import TDX

        dates = [
            d.replace("-", "")
            for d in TDX.fetch("calendar", {"start": "20200101"})[-2:]
        ]
        old = [s for s in sources if s["kind"] == "pool"]
        for spec, date in zip(old, reversed(dates)):
            spec["url"] = spec["url"].replace("date=" + spec["date"], "date=" + date)
            spec["name"] = "东财/涨停池/" + date
            spec["date"] = date
    except Exception:
        pass
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
        results = list(pool.map(one, sources))
    return {
        "checked_at": time.time(),
        "rounds": rounds,
        "timeout_seconds": timeout,
        "sources": results,
        "ifind": {
            "status": "需要授权凭据；公共探测未读取凭据",
            "interfaces": [
                "get_access_token",
                "data_pool",
                "real_time_quotation",
                "cmd_history_quotation",
                "smart_stock_picking",
            ],
        },
    }


_health = {"checked_at": None, "sources": [], "pending": True}
_health_lock = __import__("threading").Lock()


def health_snapshot():
    with _health_lock:
        snapshot = dict(_health)
    snapshot["health_age_seconds"] = (
        round(time.time() - snapshot["checked_at"], 1)
        if snapshot["checked_at"]
        else None
    )
    snapshot["stale"] = (
        snapshot["health_age_seconds"] is None or snapshot["health_age_seconds"] > 600
    )
    return snapshot


def start_health_monitor():
    def loop():
        global _health
        while True:
            try:
                result = run(rounds=1, timeout=4)
                result["pending"] = False
                with _health_lock:
                    _health = result
            except Exception:
                pass  # retain dated snapshot; UI marks it stale after 600 seconds
            time.sleep(300)

    __import__("threading").Thread(
        target=loop, daemon=True, name="source-health"
    ).start()


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("--rounds", type=int, default=3)
    p.add_argument("--timeout", type=float, default=6)
    a = p.parse_args()
    if not 1 <= a.rounds <= 10:
        p.error("rounds must be 1..10")
    print(json.dumps(run(a.rounds, a.timeout), ensure_ascii=False, indent=2))
