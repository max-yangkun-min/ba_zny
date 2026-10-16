"""V2 data contract, executed only in the standalone local market process."""

import datetime as dt
from collections import Counter
from tdx_provider import TDX


def industry_tree():
    response = query({"key": "sector_tree"})
    nodes = [
        n for n in response["data"]["nodes"] if str(n.get("code", "")).startswith("881")
    ]
    counts = Counter(n["name"] for n in nodes)
    # Membership lookup requires an unambiguous name in this same source.
    nodes = [n for n in nodes if counts[n["name"]] == 1]
    if not nodes:
        raise ValueError("通达信行业目录不足，请重试")
    return {
        "nodes": nodes,
        "groups": [
            {"name": "通达信行业", "children": sorted(n["name"] for n in nodes)}
        ],
        "source": response["source"],
        "fetched_at": response["fetched_at"],
        "data_insufficient": False,
    }


def query(body):
    key = body.get("key")
    params = dict(body.get("params") or {})
    if key not in {
        "quote",
        "quotes",
        "daily",
        "calendar",
        "industry_members",
        "sector_tree",
        "corporate_actions",
    }:
        raise ValueError("未接入的数据能力")
    if key == "daily":
        # Never use today's forward-adjusted prices for a historical decision.
        params["adjust"] = "none"
    if key == "industry_members":
        names = params.get("names")
        if (
            not isinstance(names, list)
            or not names
            or not all(isinstance(n, str) and n for n in names)
        ):
            raise ValueError("industry_members 需要 names 行业名称数组")
        available = {n["name"] for n in industry_tree()["nodes"]}
        invalid = [n for n in names if n not in available]
        if invalid:
            raise ValueError(
                "行业不在当前通达信目录："
                + "、".join(invalid)
                + "；请重新选择行业，不要反复重试相同名称"
            )
    data = TDX.fetch(key, params)
    if key == "industry_members" and isinstance(data, dict):
        from historical_data import save_members

        # Provider cache is at most 45s. Preserve its original receipt time.
        cached = TDX.cache.get((key, tuple(params.get("names", []))))
        observed = (
            dt.datetime.fromtimestamp(cached[1], dt.timezone.utc)
            if cached
            else dt.datetime.now(dt.timezone.utc)
        )
        save_members(data, observed.isoformat())
    if key == "calendar" and params.get("end"):
        data = [day for day in data if day <= params["end"]]
    if key == "daily":
        data = [
            bar
            for bar in data
            if (not params.get("start") or bar["date"] >= params["start"])
            and (not params.get("end") or bar["date"] <= params["end"])
        ]
    if data is None or data == {}:
        raise ValueError("数据源未返回所需数据")
    market_time = None
    if isinstance(data, dict):
        market_time = data.get("time") or data.get("source_time")
    elif isinstance(data, list) and data and isinstance(data[-1], dict):
        market_time = data[-1].get("date")
    if key == "calendar" and data:
        market_time = data[-1]
    missing = []
    if key == "quotes":
        missing = [
            {"code": code, "reason": "数据源未返回该标的报价"}
            for code in params.get("codes", [])
            if str(code).split(".")[0] not in data
        ]
    if key in {"daily", "calendar"} and not data:
        raise ValueError("请求区间无可用数据")
    return {
        "data": data,
        "source": "通达信",
        "market_time": market_time,
        "fetched_at": dt.datetime.now(dt.timezone.utc).isoformat(),
        "coverage": {
            "requested": params,
            "returned_count": len(data) if isinstance(data, (list, dict)) else 1,
            "historical_membership_verified": False
            if key in {"sector_tree", "industry_members"}
            else None,
        },
        "missing": missing,
        "adjustment": "none" if key == "daily" else None,
    }
