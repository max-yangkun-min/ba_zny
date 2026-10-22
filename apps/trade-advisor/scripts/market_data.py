"""Market provider boundary. No strategy rules or model calls live here."""
import datetime as dt
from concurrent.futures import ThreadPoolExecutor
import json
import re
import time
from tdx_provider import TDX
from tdx_market import market_code


# Shared across HTTP batches; queued tasks check the batch deadline before fetching.
PUBLIC_QUERIES = ThreadPoolExecutor(max_workers=3, thread_name_prefix="market-query")

def _stamp(value):
    if not value:
        return None
    text = str(value)
    if len(text) == 14 and text.isdigit():
        return dt.datetime.strptime(text, "%Y%m%d%H%M%S").replace(
            tzinfo=dt.timezone(dt.timedelta(hours=8))
        ).isoformat()
    if len(text) == 19 and text[10] == " ":
        return dt.datetime.strptime(text, "%Y-%m-%d %H:%M:%S").replace(
            tzinfo=dt.timezone(dt.timedelta(hours=8))
        ).isoformat()
    return text


def query(body):
    if body.get("asOf"):
        raise ValueError("历史可得时点尚未核验，不能使用当前截面替代")
    if body.get("source") != "tdx":
        return public_query(body)
    capability, params = body.get("capability"), dict(body.get("params") or {})
    keys = {"quotes": "quotes", "daily": "daily_batch", "minute": "minute",
            "calendar": "calendar", "industries": "sector_tree", "members": "industry_members",
            "corporate_actions": "corporate_actions"}
    if capability not in keys:
        raise ValueError("该来源尚未接入所选能力")
    key = keys[capability]
    if capability == "daily":
        params["adjust"] = "none"
    with TDX.lock:
        unknown_before = getattr(TDX, "unknown_invocations", 0)
        before = TDX.sdk_invocations
        raw = TDX.fetch(key, params)
        invocations = (TDX.sdk_invocations - before
                       if getattr(TDX, "unknown_invocations", 0) == unknown_before else None)
        now = time.time()
        if key == "quotes":
            stamps = [TDX.cache.get(("quote", market_code(code)), (None, now))[1]
                      for code in params.get("codes", [])]
            fetched = min(stamps) if stamps else now
        elif key == "sector_tree":
            fetched = TDX.cache.get((key, None), (None, now))[1]
        elif key == "industry_members":
            fetched = TDX.cache.get((key, tuple(params.get("names", []))), (None, now))[1]
        else:
            ck = ("market", key, json.dumps(params, sort_keys=True))
            fetched = TDX.cache.get(ck, (None, now))[1]
    rows, missing = [], []
    if capability == "quotes":
        for code in params.get("codes", []):
            quote = (raw or {}).get(code[:6])
            if quote:
                rows.append({**quote, "code": code})
            else:
                missing.append({"code": code, "reason": "来源未返回该证券报价"})
    elif capability == "daily":
        for code in params.get("codes", []):
            bars = (raw or {}).get(code[:6], [])
            bars = [b for b in bars if (not params.get("start") or b["date"] >= params["start"])
                    and (not params.get("end") or b["date"] <= params["end"])]
            rows.extend({**bar, "code": code} for bar in bars)
            if not bars:
                missing.append({"code": code, "reason": "来源未返回请求区间日K（无数据、失败退避或本批取数超时）"})
    elif capability == "industries":
        rows = [{**node, "classification": "tdx"} for node in (raw or {}).get("nodes", [])
                if str(node.get("code", "")).startswith("881")]
    elif capability == "members":
        for name in params.get("names", []):
            group = (raw or {}).get(name)
            if not group:
                missing.append({"reason": "行业未返回成员：" + name})
                continue
            rows.extend({"industry_code": group["code"], "industry_name": name,
                         "classification": "tdx", "code": market_code(code), "name": label}
                        for code, label in group.get("members", {}).items())
    elif capability == "calendar":
        rows = [{"date": day} for day in raw or [] if not params.get("end") or day <= params["end"]]
    elif capability == "minute":
        rows = [{**bar, "code": params["code"]} for bar in raw or []]
    elif capability == "corporate_actions":
        if not isinstance(raw, dict) or not isinstance(raw.get("events"), list):
            raise ValueError("公司行动响应结构不足")
        rows = [{"code": params["code"], "exDate": event["date"], "type": event["type"],
                 "rawValues": event["values"], "availableAt": None} for event in raw["events"]]
        missing.append({"reason": "来源原始除权记录；四项原始数值语义、公告/支付/到账时间及完整覆盖未核验，不能据此准入权益记账"})
    if not rows and not missing:
        missing.append({"reason": "来源未返回所请求的数据；不据此推断零事件或零收益"})
    market_time = max((str(r.get("day") or r.get("time") or r.get("date") or "") for r in rows), default="")
    return {"rows": rows, "source": "通达信", "marketTime": _stamp(market_time),
            "fetchedAt": dt.datetime.fromtimestamp(fetched, dt.timezone.utc).isoformat(),
            "adjustment": "none" if capability in ("daily", "minute") else None,
            "classification": "tdx" if capability in ("industries", "members") else None,
            "classificationVersion": None, "availableAt": None, "availableAtEvidence": None,
            "pointInTimeVerified": False, "missing": missing, "sdkInvocations": invocations}


def public_query(body):
    """Existing isolated free adapters share the market evidence contract.

    A historical price response does not prove historical publication/industry coverage.
    No TDX token or model credential is passed to these processes.
    """
    from historical_data import query as history
    source, capability = body.get("source"), body.get("capability")
    if source == "sw" and capability in {"industries", "members"}:
        receipt = history("sw_industries" if capability == "industries" else "sw_members", body.get("params") or {}, timeout=60)
        return {"rows": receipt["data"], "source": receipt["source"], "marketTime": None,
                "fetchedAt": receipt["fetched_at"], "adjustment": None, "classification": "sw",
                "classificationVersion": None, "availableAt": None, "availableAtEvidence": None,
                "pointInTimeVerified": False, "missing": receipt.get("missing", []), "sdkInvocations": 0}
    if source == "baostock" and capability == "securities":
        params = body.get("params") or {}
        search = str(params.get("search", "")).strip().casefold()
        limit = params.get("limit", 20)
        if not search or len(search) > 64 or isinstance(limit, bool) or not isinstance(limit, int) or not 1 <= limit <= 100:
            raise ValueError("证券查询条件无效")
        exact = re.fullmatch(r"(\d{6})(?:\.(sh|sz))?", search)
        if exact:
            digits, market = exact.groups()
            market = market or ("sh" if digits.startswith("6") else "sz" if digits.startswith(("0", "3")) else None)
            if not market:
                raise ValueError("证券身份查询目前仅支持沪深证券")
            receipt = history("security", {"code": digits + "." + market.upper()}, timeout=20)
        else:
            receipt = history("securities", {}, timeout=20)
        rows = [r for r in receipt["data"] if search in str(r.get("code", "")).casefold() or search in str(r.get("name", "")).casefold()][:limit]
        return {"rows": rows, "source": "BaoStock", "marketTime": None, "fetchedAt": receipt["fetched_at"], "adjustment": None, "classification": None, "classificationVersion": None, "availableAt": None, "availableAtEvidence": None, "pointInTimeVerified": False, "missing": [], "sdkInvocations": 0}
    key = {("baostock", "daily"): "daily", ("baostock", "calendar"): "calendar",
           ("sse", "news"): "news_sse", ("baostock", "financials"): "finance_metrics",
           ("cninfo", "announcements"): "announcements", ("cninfo", "financials"): "financials",
           ("tencent", "daily"): "tencent", ("cninfo", "corporate_actions"): "actions"}.get((source, capability))
    if not key:
        raise ValueError("所选来源尚未接入该能力")
    params = dict(body.get("params") or {})
    rows, missing, stamps = [], [], []
    codes = params.get("codes", [params.get("code")]) if key not in {"calendar", "news_sse"} else [None]
    # Bounded batches avoid leaving a long-running HTTP worker after disconnect.
    if len(codes) > 10:
        raise ValueError("免费历史源每批最多10只证券，请拆分查询；不会退回通达信取数")
    started = time.monotonic()
    label = {"baostock": "BaoStock", "tencent": "腾讯证券", "cninfo": "巨潮资讯", "sse": "上海证券交易所"}[source]
    def fetch(code):
        remaining = 70 - (time.monotonic() - started)
        if remaining <= 0:
            raise ValueError("本批历史取数达到时间限制")
        p = {k: params[k] for k in ("start", "end") if k in params}
        if code:
            p["code"] = code
        elif key == "news_sse" and params.get("code"):
            p["code"] = params["code"]
        return history(key, p, timeout=min(20, remaining))

    # Submit all independent work first, then assemble in the requested order.
    pending = [(code, PUBLIC_QUERIES.submit(fetch, code)) for code in codes]
    for code, future in pending:
        try:
            receipt = future.result()
            stamps.append(receipt["fetched_at"])
            data = receipt["data"]
            if key == "calendar":
                rows.extend({"date": day} for day in data)
            elif key == "actions":
                rows.extend({"code": code, **event} for event in data["events"])
                missing.append({"code": code, "reason": data["reason"]})
            else:
                if key == "tencent":
                    rows.extend({"code": code, **{k: bar.get(k) for k in ("date", "open", "high", "low", "close")},
                                 "volume": None, "amount": None, "raw": bar} for bar in data)
                    missing.append({"code": code, "reason": "腾讯资料用于价格交叉校验，量额字段及其单位尚未核验"})
                else:
                    rows.extend({**bar, "code": code, **({"observedAt": receipt["fetched_at"]} if key in {"announcements", "financials"} else {})} for bar in data)
                missing.extend({"code": code, "reason": bar["date"] + "：" + bar["missing_reason"]}
                               for bar in data if bar.get("missing_reason"))
            missing.extend({"code": code, "reason": m["reason"]} for m in receipt.get("missing", []))
        except (ValueError, KeyError, TypeError):
            missing.append({"code": code, "reason": "该免费来源读取失败或请求区间资料不足"})
    if not rows and not missing and capability != "calendar":
        missing.append({"reason": "请求区间没有资料；不据此推断公司行动为零"})
    if not stamps:
        raise ValueError("该免费来源本次没有取得有效响应")
    return {"rows": rows, "source": label,
            "marketTime": max((str(r.get("date") or r.get("ex_date") or r.get("publicationDate") or "") for r in rows), default="") or None,
            "fetchedAt": min(stamps),
            "adjustment": "none" if capability == "daily" else None,
            "classification": None, "classificationVersion": None, "availableAt": None,
            "availableAtEvidence": None, "pointInTimeVerified": False,
            "missing": missing, "sdkInvocations": 0}
