"""CNInfo's public announcement/report index. It is not a financial-metric feed.

Keep original receipts. An announcement date does not prove its first available
intraday timestamp or that today's search includes every historical revision.
"""

import datetime as dt
import hashlib
import json
import re
import urllib.parse
import urllib.request

ORIGIN = "https://www.cninfo.com.cn"
TZ = dt.timezone(dt.timedelta(hours=8))


def post(path, fields):
    request = urllib.request.Request(
        ORIGIN + path,
        data=urllib.parse.urlencode(fields).encode(),
        headers={"User-Agent": "Mozilla/5.0", "Referer": ORIGIN + "/"},
    )
    with urllib.request.urlopen(request, timeout=12) as response:
        raw = response.read(4 * 1024 * 1024 + 1)
    if len(raw) > 4 * 1024 * 1024:
        raise ValueError("巨潮公告响应超出预算")
    return json.loads(raw), {
        "url": ORIGIN + path,
        "request": fields,
        "sha256": hashlib.sha256(raw).hexdigest(),
        "responseText": raw.decode("utf-8"),
    }


def report_period(title):
    match = re.search(r"(20\d{2})年", title)
    if not match:
        return None
    for keyword, end in [
        ("第一季度", "03-31"),
        ("第三季度", "09-30"),
        ("半年度", "06-30"),
        ("年度", "12-31"),
    ]:
        if keyword + "报告" in title:
            return match[1] + "-" + end
    return None


def fetch_documents(key, params):
    code = params["code"]
    if not re.fullmatch(r"\d{6}\.(SH|SZ)", code):
        raise ValueError("巨潮索引当前仅支持沪深证券")
    mapping, receipt = post(
        "/new/information/topSearch/query", {"keyWord": code[:6], "maxNum": "10"}
    )
    candidates = [
        r for r in mapping if r.get("code") == code[:6] and r.get("category") == "A股"
    ]
    if len(candidates) != 1 or not candidates[0].get("orgId"):
        raise ValueError("证券与巨潮组织身份无法唯一对应")
    org_id = candidates[0]["orgId"]
    raw_receipts, rows, seen, missing = [receipt], [], set(), []
    for page in range(1, 4):
        response, receipt = post(
            "/new/hisAnnouncement/query",
            {
                "stock": code[:6] + "," + org_id,
                "pageNum": str(page),
                "pageSize": "30",
                "tabName": "fulltext",
                "column": "sse" if code.endswith(".SH") else "szse",
                "plate": "",
                "searchkey": "",
                "secid": "",
                "category": "",
                "trade": "",
                "seDate": params["start"] + "~" + params["end"],
                "sortName": "time",
                "sortType": "asc",
                "isHLtitle": "false",
            },
        )
        raw_receipts.append(receipt)
        records = response.get("announcements") or []
        if not isinstance(records, list) or not isinstance(
            response.get("totalAnnouncement"), int
        ):
            raise ValueError("巨潮索引响应缺少覆盖字段")
        for record in records:
            if record.get("secCode") != code[:6] or record.get("orgId") != org_id:
                raise ValueError("公告证券身份与请求不符")
            title = re.sub(r"<[^>]*>", "", str(record.get("announcementTitle", "")))
            identity, path = (
                str(record.get("announcementId", "")),
                str(record.get("adjunctUrl", "")),
            )
            if not identity or not re.fullmatch(
                r"finalpage/\d{4}-\d{2}-\d{2}/[A-Za-z0-9_.-]+", path
            ):
                raise ValueError("公告原文引用无效")
            timestamp = record.get("announcementTime")
            if not isinstance(timestamp, (int, float)) or isinstance(timestamp, bool):
                raise ValueError("公告日期缺失")
            published_date = (
                dt.datetime.fromtimestamp(timestamp / 1000, TZ).date().isoformat()
            )
            if not params["start"] <= published_date <= params["end"]:
                raise ValueError("公告返回日期超出请求范围")
            period = report_period(title)
            if key == "financials" and not period:
                continue
            if identity in seen:
                continue
            seen.add(identity)
            rows.append(
                {
                    "id": identity,
                    "code": code,
                    "name": str(record.get("secName", "")),
                    "title": title,
                    "url": "https://static.cninfo.com.cn/" + path,
                    "publicationDate": published_date,
                    "publishedAt": None,
                    "publicationPrecision": "day",
                    "firstPublishedAt": None,
                    "reportPeriod": period,
                    "isRevision": any(
                        word in title for word in ["更正", "修订", "补充"]
                    ),
                    "documentKind": "periodic_report_index"
                    if key == "financials"
                    else "announcement_index",
                    "receiptSha256": receipt["sha256"],
                }
            )
        if not response.get("hasMore"):
            break
        if page == 3:
            missing.append(
                {
                    "code": code,
                    "reason": "公告查询超过90条预算，仅返回前三页；请缩小日期区间",
                }
            )
    if key == "financials":
        missing.append(
            {
                "code": code,
                "reason": "本能力提供定期报告原文索引，未解析财务指标、全部更正关系或核验首次公开时点",
            }
        )
    return {
        "data": rows,
        "source": "巨潮资讯",
        "rawReceipts": raw_receipts,
        "missing": missing,
    }
