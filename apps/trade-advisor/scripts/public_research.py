"""Bounded public research adapters. Observed data never proves historical PIT."""
import datetime as dt
from concurrent.futures import ThreadPoolExecutor
import hashlib
import math
import re
from urllib.parse import urljoin


def get(url):
    import requests
    response = requests.get(url, timeout=12, headers={"User-Agent": "Mozilla/5.0"})
    response.raise_for_status()
    if len(response.content) > 4 * 1024 * 1024:
        raise ValueError("公开资料超出响应预算")
    return response.content


def sw_directory():
    from bs4 import BeautifulSoup
    url = "https://legulegu.com/stockdata/sw-industry-overview"
    raw = get(url)
    soup = BeautifulSoup(raw, "html.parser")
    rows = []
    for level in (1, 2, 3):
        group = soup.find(id=f"level{level}Items")
        if group is None:
            raise ValueError("申万目录页面结构已改变")
        codes = group.select(".lg-industries-item-chinese-title")
        names = group.select(".lg-industries-item-number")
        if len(codes) != len(names):
            raise ValueError("申万目录代码和名称数量不一致")
        for code, name in zip(codes, names):
            identifier = code.get_text(strip=True)
            label = name.get_text(strip=True).split("(")[0]
            if not re.fullmatch(r"\d{6}\.SI", identifier) or not label:
                raise ValueError("申万目录字段无法识别")
            rows.append({"code": identifier, "name": label, "level": level,
                         "classification": "sw", "classificationVersion": None})
    if not rows or len({r["code"] for r in rows}) != len(rows):
        raise ValueError("申万目录为空或存在代码冲突")
    return {"data": rows, "source": "申万分类 / 乐咕乐股", "receipts": [
        {"url": url, "sha256": hashlib.sha256(raw).hexdigest(),
         "responseText": raw.decode("utf-8")}], "missing": [
        {"reason": "当前申万目录转载；分类版本和历史可得时点未独立核验"}]}


def sw_members(params):
    import pandas as pd
    from io import StringIO
    directory = sw_directory()
    rows, receipts = [], directory["receipts"]
    nodes = []
    for selected in params["names"]:
        matches = [r for r in directory["data"] if selected in (r["code"], r["name"])]
        if len(matches) != 1:
            raise ValueError("请从申万独立目录选择唯一行业代码")
        node = matches[0]
        url = "https://legulegu.com/stockdata/index-composition?industryCode=" + node["code"]
        nodes.append((node, url))
    with ThreadPoolExecutor(max_workers=3) as pool:
        pending = [(node, url, pool.submit(get, url)) for node, url in nodes]
        pages = [(node, url, future.result()) for node, url, future in pending]
    for node, url, raw in pages:
        table = pd.read_html(StringIO(raw.decode("utf-8")), converters={"股票代码": str})[0]
        for item in table.to_dict("records"):
            code = str(item.get("股票代码", "")).strip().upper()
            if re.fullmatch(r"[036]\d{5}", code):
                code += ".SH" if code.startswith("6") else ".SZ"
            if not re.fullmatch(r"\d{6}\.(SH|SZ|BJ)", code):
                raise ValueError("申万成分证券身份无法识别")
            rows.append({"industry_code": node["code"], "industry_name": node["name"],
                         "classification": "sw", "code": code,
                         "name": str(item.get("股票简称", ""))})
        receipts.append({"url": url, "sha256": hashlib.sha256(raw).hexdigest(), "responseText": raw.decode("utf-8")})
    return {"data": rows, "source": directory["source"], "receipts": receipts,
            "missing": [{"reason": "当前成分转载，不含历史生效/退出与首次可得证明"}]}


def exchange_news(params):
    from bs4 import BeautifulSoup
    url = "https://www.sse.com.cn/aboutus/mediacenter/hotandd/"
    raw = get(url)
    rows, seen = [], set()
    for item in BeautifulSoup(raw, "html.parser").find_all("a", href=True):
        match = re.search(r"/c_(\d{8})_\d+\.shtml$", item["href"])
        if not match:
            continue
        published = dt.datetime.strptime(match[1], "%Y%m%d").date().isoformat()
        link = urljoin(url, item["href"])
        title = item.get_text(" ", strip=True)
        if not link.startswith("https://www.sse.com.cn/aboutus/mediacenter/hotandd/") or link in seen:
            continue
        seen.add(link)
        if not params["start"] <= published <= params["end"]:
            continue
        # This feed is market news; never label unrelated articles as stock news.
        if params.get("code") and params["code"][:6] not in title:
            continue
        rows.append({"id": hashlib.sha256(link.encode()).hexdigest(), "title": title,
                     "url": link, "publicationDate": published, "publishedAt": None,
                     "firstPublishedAt": None, "scope": "market", "source": "上海证券交易所"})
    return {"data": rows, "source": "上海证券交易所", "receipts": [
        {"url": url, "sha256": hashlib.sha256(raw).hexdigest(), "responseText": raw.decode("utf-8")}],
        "missing": [{"reason": "仅上交所热点动态当前列表；未遍历历史分页、全文或核验首次公开时间；有证券筛选时仅匹配标题代码"}]}


def financial_metrics(bs, params):
    start, end = dt.date.fromisoformat(params["start"]), dt.date.fromisoformat(params["end"])
    first = start - dt.timedelta(days=190)
    rows = []
    for year in range(first.year, end.year + 1):
        for quarter, month in enumerate((3, 6, 9, 12), 1):
            period = dt.date(year, month, (31 if month in (3, 12) else 30))
            if not first <= period <= end:
                continue
            result = bs.query_profit_data(code=params["code"][-2:].lower() + "." + params["code"][:6], year=year, quarter=quarter)
            while result.error_code == "0" and result.next():
                raw = dict(zip(result.fields, result.get_row_data()))
                if not start.isoformat() <= raw.get("pubDate", "") <= end.isoformat():
                    continue
                metrics = {}
                for key in ("roeAvg", "npMargin", "gpMargin", "netProfit", "epsTTM", "MBRevenue", "totalShare", "liqaShare"):
                    value = raw.get(key)
                    if value not in (None, ""):
                        parsed = float(value)
                        if not math.isfinite(parsed):
                            raise ValueError("财务指标非有限数值")
                        metrics[key] = parsed
                rows.append({"code": params["code"], "reportPeriod": raw.get("statDate"),
                             "publicationDate": raw["pubDate"], "firstPublishedAt": None,
                             "metrics": metrics, "raw": raw})
            if result.error_code != "0":
                raise ValueError("BaoStock季度财务查询失败")
    return {"data": rows, "source": "BaoStock", "missing": [{"reason": "季度盈利指标为当前供应商版本；未证明更正前原值及首次公开时间，不用于严格历史准入；金额/比率以 raw 字段定义为准"}]}
