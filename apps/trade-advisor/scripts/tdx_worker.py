"""隔离原生SDK并复用连接，屏蔽原生输出及供应商原始错误。"""

import configparser
import importlib.util
import json
import os
from pathlib import Path
import sys
from tdx_provider import code_of, number, parse_funds, source_time

SDK_INVOCATIONS = {}


class CountedSDK:
    def __init__(self, sdk):
        self.sdk = sdk

    def __getattr__(self, name):
        value = getattr(self.sdk, name)
        if not callable(value):
            return value

        def call(*args, **kwargs):
            SDK_INVOCATIONS[name] = SDK_INVOCATIONS.get(name, 0) + 1
            return value(*args, **kwargs)
        return call


def execute(req):
    spec = importlib.util.find_spec("tdxaidata")
    if spec is None:
        raise ValueError("SDK未安装")
    ini = Path(spec.origin).parent / "lib/TdxAiData.ini"
    cfg = configparser.ConfigParser(
        strict=False
    )
    cfg.read(ini)
    if not cfg.has_section("Token"):
        cfg.add_section("Token")
    private = json.loads(Path(req["config"]).read_text())
    cfg.set("Token", "token", private["token"])
    fd = os.open(ini, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    os.fchmod(fd, 0o600)
    with os.fdopen(fd, "w") as f:
        cfg.write(f)
    if req["key"] == "configure":
        return {"configured": True}
    from tdxaidata import tqs
    tqs = CountedSDK(tqs)

    key, p = req["key"], req["params"]
    from tdx_market import CAPABILITIES, execute as market_execute

    if key in CAPABILITIES:
        return market_execute(tqs, key, p)
    if key == "fund_batch":
        codes = p["codes"]
        result = {}
        for start in range(0, len(codes), 200):
            batch = codes[start : start + 200]
            more = tqs.get_more_info_batch(batch, ["HqDate", "Zjl_HB"])
            snaps = tqs.get_market_snapshot_batch(batch, ["RefreshTime", "Amount"])
            try:
                result.update(parse_funds(more, snaps))
            except ValueError:
                pass
        if not result:
            raise ValueError("通达信资金数据不足")
        return result
    if key == "quote_backup":
        c = code_of(p["code"])
        s = tqs.get_market_snapshot(c)
        m = tqs.get_more_info(c, ["HqDate"])
        at = source_time(m["HqDate"], s["RefreshTime"])
        return {
            "code": c[:6],
            "symbol": c[:6],
            "name": s.get("Name") or c[:6],
            "last": number(s["Now"]),
            "prev_close": number(s["LastClose"]),
            "open": number(s["Open"]),
            "high": number(s["Max"]),
            "low": number(s["Min"]),
            "volume": number(s["Volume"]) * 100,
            "amount": number(s["Amount"]) * 10000,
            "time": at,
            "source": "通达信",
            "src": "tdx",
            "change_pct": (number(s["Now"]) / number(s["LastClose"]) - 1) * 100,
        }
    if key == "limit_events":
        ranks = []
        start = 0
        while start < 20000:
            d = tqs.get_domain_sorthq(
                domain=6, colname="ZAF", sorttype=1, wantnum=200, startxh=start
            )
            if hasattr(d, "to_dict"):
                rows = d.to_dict("records")
            elif isinstance(d, dict):
                rows = [
                    dict(zip(d, [d[k][i] for k in d]))
                    for i in range(len(d.get("Code", [])))
                ]
            else:
                rows = d or []
            if not rows:
                if start == 0:
                    raise ValueError("排名数据为空")
                break
            ranks.extend(
                r
                for r in rows
                if str(r.get("Code", "")).endswith((".SH", ".SZ"))
                and number(r["ZAF"]) >= 0
            )
            start += len(rows)
            if len(rows) < 200 or number(rows[-1]["ZAF"]) < 0:
                break
        else:
            raise ValueError("排名分页不完整")
        rank = {r["Code"]: r for r in ranks}
        codes = list(rank)
        confirmed = []
        dates = set()
        for start in range(0, len(codes), 200):
            more = tqs.get_more_info_batch(
                codes[start : start + 200], ["HqDate", "ZTPrice", "FCAmo"]
            )
            if not isinstance(more, dict) or any(
                c not in more for c in codes[start : start + 200]
            ):
                raise ValueError("涨停核验不完整")
            for c, m in more.items():
                dates.add(str(m["HqDate"]))
                if (
                    number(m["ZTPrice"]) > 0
                    and abs(number(rank[c]["Now"]) - number(m["ZTPrice"])) < 0.005
                    and number(m["FCAmo"]) > 0
                ):
                    confirmed.append(c)
        m = tqs.get_more_info("600000.SH", ["HqDate"])
        s = tqs.get_market_snapshot("600000.SH", ["RefreshTime"])
        at = source_time(m["HqDate"], s["RefreshTime"])
        if dates and dates != {at[:8]}:
            raise ValueError("涨停日期不一致")
        pool = []
        for start in range(0, len(confirmed), 200):
            batch = confirmed[start : start + 200]
            raw = tqs._clean(tqs._tdx().get_zdt_data(",".join(batch)))
            values = raw.get("Value", raw) if isinstance(raw, dict) else {}
            if set(values) != set(batch):
                raise ValueError("涨停批量结果缺失")
            for c in batch:
                z = values[c]
                if z.get("ZDTStatusNow") not in ("1", "2"):
                    raise ValueError("涨停状态不一致")
                source_time(at[:8], z["TimeNow"])
                if int(z["FirstTimeZT"]) <= 0 or int(z["OpenTimesZT"]) < 0:
                    raise ValueError("涨停事件字段无效")
                pool.append(
                    {
                        "c": c[:6],
                        "n": rank[c]["Name"],
                        "fbt": int(z["FirstTimeZT"]),
                        "zbc": int(z["OpenTimesZT"]),
                        "lbc": int(z["DaysZTSeries"])
                        if z.get("DaysZTSeries")
                        else None,
                        "fund": None,
                        "amount": None,
                        "zdp": number(rank[c]["ZAF"]),
                        "hybk": "",
                        "source": "通达信",
                        "source_time": at,
                    }
                )
        return {
            "qdate": at[:8],
            "pool": pool,
            "source": "通达信",
            "source_time": at,
            "complete": True,
        }
    if key == "industry_members":
        sectors = tqs.get_sector_list(list_type=1)
        if hasattr(sectors, "to_dict"):
            sectors = sectors.to_dict("records")
        if isinstance(sectors, dict):
            sectors = [
                dict(zip(sectors, [sectors[k][i] for k in sectors]))
                for i in range(len(sectors.get("Code", [])))
            ]
        result = {}
        for name in dict.fromkeys(p["names"]):
            matches = [
                s
                for s in sectors or []
                if s.get("Name") == name and str(s.get("Code", "")).startswith("881")
            ]
            if len(matches) != 1:
                continue
            code = matches[0]["Code"]
            try:
                rows = tqs.get_stock_list_in_sector(code, list_type=1)
                if hasattr(rows, "to_dict"):
                    rows = rows.to_dict("records")
                if isinstance(rows, dict):
                    rows = [
                        dict(zip(rows, [rows[k][i] for k in rows]))
                        for i in range(len(rows.get("Code", [])))
                    ]
                members = {
                    str(r["Code"]).split(".")[0]: r["Name"]
                    for r in rows or []
                    if str(r.get("Code", "")).endswith((".SH", ".SZ", ".BJ"))
                    and r.get("Name")
                }
                if members:
                    result[name] = {"code": code, "members": members}
            except Exception:
                continue
        return result
    if key == "sector_tree":
        sectors = tqs.get_sector_list(list_type=1)
        if hasattr(sectors, "to_dict"):
            sectors = sectors.to_dict("records")
        if isinstance(sectors, dict):
            sectors = [
                dict(zip(sectors, [sectors[k][i] for k in sectors]))
                for i in range(len(sectors.get("Code", [])))
            ]
        if not sectors:
            raise ValueError("板块列表为空")
        nodes = []
        for s in sectors:
            code = str(s.get("Code", "")).strip()
            name = str(s.get("Name", "")).strip()
            if not code or not name:
                continue
            nodes.append({"code": code, "name": name})
        if not nodes:
            raise ValueError("板块列表数据不足")
        return {"nodes": nodes, "source": "通达信板块列表", "count": len(nodes)}
    raise ValueError("未知能力")


if __name__ == "__main__":
    requests = (json.loads(line) for line in sys.stdin if line.strip()) if "--serve" in sys.argv else [json.load(sys.stdin)]
    saved = os.dup(1)
    null = os.open(os.devnull, os.O_WRONLY)
    os.dup2(null, 1)
    os.dup2(null, 2)
    os.close(null)
    with os.fdopen(saved, "w", encoding="utf-8") as out:
        for req in requests:
            SDK_INVOCATIONS.clear()
            try:
                data = execute(req)
                encoded = json.dumps({"data": data, "sdk_invocations": SDK_INVOCATIONS}, ensure_ascii=False, allow_nan=False)
            except Exception:
                encoded = json.dumps({"error": "通达信连接失败或数据不足", "sdk_invocations": SDK_INVOCATIONS}, ensure_ascii=False)
            out.write(encoded + "\n")
            out.flush()
