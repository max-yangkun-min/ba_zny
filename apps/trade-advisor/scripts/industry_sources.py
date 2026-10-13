"""Industry-only membership: THS full pagination -> EM industry -> narrow Sina.
Never mix concept catalogs or silently treat the first page as complete.
"""

import html
import json
import re
import time


def normal(name):
    return re.sub(r"(行业|产业|Ⅱ|Ⅲ|II|III)$", "", str(name).strip())


def pairs(text):
    return dict(
        (code, html.unescape(name).strip())
        for code, name in re.findall(
            r'stockpage\.10jqka\.com\.cn/(\d{6})/?["\'][^>]*>([^<]+)</a>', text
        )
    )


def ths_members(node, get, force=False):
    if not re.fullmatch(r"\d{6}", str(node["code"])):
        return {
            "members": {},
            "complete": False,
            "error": "非同花顺行业代码",
            "pages": [],
        }
    base = "https://q.10jqka.com.cn/thshy/detail/code/" + node["code"] + "/"
    members = {}
    evidence = []
    pages = 1
    for page in range(1, 51):
        if page > pages:
            break
        url = base if page == 1 else base + f"page/{page}/"
        error = None
        for attempt in range(2):
            if page > 1 or attempt:
                time.sleep(0.35 if not attempt else 0.7)
            try:
                text = get(
                    url,
                    force=force or bool(attempt),
                    decode="gbk",
                    headers={"Referer": "https://q.10jqka.com.cn/thshy/"},
                )
                if not pairs(text) and re.search(
                    r"location\.href\s*=.*upass\.10jqka\.com\.cn/login", text
                ):
                    raise ValueError("同花顺要求登录，停止匿名分页")
                heading = re.search(
                    r"<h3[^>]*>\s*([^<]+)<span[^>]*>(\d{6})</span>", text
                )
                if (
                    not heading
                    or heading.group(2) != node["code"]
                    or html.unescape(heading.group(1)).strip() != node["name"]
                ):
                    raise ValueError("页面行业身份不符，拒绝通用股票表")
                match = re.search(r"page_info[^>]*>\s*(\d+)/(\d+)", text)
                current, total = map(int, match.groups()) if match else (1, 1)
                rows = pairs(text)
                if current != page or not rows:
                    raise ValueError("页码不符/成分为空")
                if page > 1 and (total != pages or not set(rows) - set(members)):
                    raise ValueError("分页重复/总页数变化")
                pages = total
                if pages > 50:
                    raise ValueError("行业分页数超出安全上限")
                members.update(rows)
                evidence.append(
                    {
                        "url": url,
                        "page": page,
                        "pages": pages,
                        "count": len(rows),
                        "attempt": attempt + 1,
                    }
                )
                error = None
                break
            except Exception as e:
                error = str(e)
                # A login redirect is not accepted as data; one bounded repeat can recover a transient challenge.
        if error:
            evidence.append({"url": url, "page": page, "error": error})
            return {
                "members": members,
                "complete": False,
                "error": error,
                "pages": evidence,
            }
    return {"members": members, "complete": bool(members), "pages": evidence}


def em_industries(get, force=False):
    out = {}
    expected = None
    for page in range(1, 11):
        url = f"http://push2delay.eastmoney.com/api/qt/clist/get?pn={page}&pz=100&np=1&fltt=2&invt=2&fid=f3&po=1&fs=m:90+t:2&fields=f12,f14"
        payload = json.loads(get(url, force=force)).get("data") or {}
        rows = payload.get("diff") or []
        rows = list(rows.values()) if isinstance(rows, dict) else rows
        expected = payload.get("total")
        for row in rows:
            if row.get("f12") and row.get("f14"):
                out[row["f12"]] = {"code": row["f12"], "name": row["f14"]}
        if expected is not None and len(out) >= expected:
            return list(out.values())
        if not rows:
            break
    raise ValueError("东财行业目录分页不足")


def em_members(node, get, force=False):
    out = {}
    evidence = []
    for page in range(1, 31):
        url = f"http://push2delay.eastmoney.com/api/qt/clist/get?pn={page}&pz=100&np=1&fltt=2&invt=2&fid=f3&po=1&fs=b:{node['code']}&fields=f12,f14"
        payload = json.loads(get(url, force=force)).get("data") or {}
        rows = payload.get("diff") or []
        rows = list(rows.values()) if isinstance(rows, dict) else rows
        if not rows:
            raise ValueError("东财成分为空")
        before = len(out)
        for row in rows:
            if row.get("f12") and row.get("f14"):
                out[str(row["f12"])] = str(row["f14"])
        evidence.append({"url": url, "page": page, "count": len(rows)})
        if payload.get("total") is not None and len(out) >= int(payload["total"]):
            return out, evidence
        if len(out) == before:
            raise ValueError("东财重复页")
        time.sleep(0.25)
    raise ValueError("东财成分分页不足")


def resolve_members(node, get, sina_map, sina_members, force=False):
    ths = ths_members(node, get, force)
    meta = {
        "selected_sector": node["name"],
        "checked_at": time.time(),
        "source_time": None,
        "ths_pages": ths["pages"],
    }
    if ths["complete"]:
        return ths["members"], dict(
            meta, source="同花顺行业全量成分", approximate=False, complete=True
        )
    meta["fallback_reasons"] = [ths.get("error", "同花顺成分不足")]
    try:
        catalog = em_industries(get, force)
        matches = [n for n in catalog if normal(n["name"]) == normal(node["name"])]
        if not matches:
            raise ValueError("无同名东财行业（不采用宽行业/概念猜测）")
        chosen = sorted(
            matches,
            key=lambda n: (n["name"] != node["name"], len(n["name"]), n["code"]),
        )[0]
        rows, pages = em_members(chosen, get, force)
        return rows, dict(
            meta,
            source="东财同名行业（近似同花顺）",
            mapped_name=chosen["name"],
            mapped_code=chosen["code"],
            approximate=True,
            complete=True,
            em_pages=pages,
        )
    except Exception as e:
        meta["fallback_reasons"].append(str(e))
    catalog = sina_map()
    matches = [
        (name, code)
        for name, code in catalog.items()
        if normal(name) == normal(node["name"])
    ]
    # Broader Sina categories only contribute stocks independently verified in actual THS pages.
    aliases = {
        "半导体": "电子器件",
        "通信设备": "电子信息",
        "医疗器械": "医疗器械行业",
        "汽车零部件": "汽车制造",
        "银行": "金融行业",
        "保险": "金融行业",
    }
    broad = False
    if not matches and aliases.get(node["name"]) in catalog:
        name = aliases[node["name"]]
        matches = [(name, catalog[name])]
        broad = True
    if matches:
        name, code = sorted(matches)[0]
        rows = sina_members(code, force=force)
        found = {
            str(r["code"]): r["name"] for r in rows if r.get("code") and r.get("name")
        }
        if broad:
            found = {c: n for c, n in found.items() if c in ths["members"]}
        if found:
            # Do not throw away already verified THS members merely because the broad Sina feed lacks them.
            if broad:
                found = {**ths["members"], **found}
            return found, dict(
                meta,
                source="新浪行业（近似同花顺）"
                + ("，与同花顺成员取交集并保留已取同花顺成员" if broad else ""),
                mapped_name=name,
                mapped_code=code,
                approximate=True,
                complete=not broad,
                coverage_note="同花顺分页受限；保留已验证成员，新浪宽行业只用于交集，不跨范围"
                if broad
                else "新浪同名行业口径近似",
            )
    # Real THS partial membership is preferable to an unrelated industry, with explicit coverage limits.
    if ths["members"]:
        return ths["members"], dict(
            meta,
            source="同花顺行业已取得页面（部分成分）",
            approximate=False,
            complete=False,
            coverage_note="匿名分页未取全；不跨行业补数量",
        )
    return {}, dict(
        meta, source="数据不足", complete=False, error="各行业成分源均不可用"
    )
