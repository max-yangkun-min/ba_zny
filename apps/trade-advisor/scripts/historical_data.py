"""Durable immutable market evidence and observed TDX membership, separate from live data."""

import datetime as dt
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import sys
import threading
import time
import weakref

ROOT = Path(__file__).resolve().parents[1]
TZ = dt.timezone(dt.timedelta(hours=8))
QUERY_LOCKS_LOCK = threading.Lock()
QUERY_LOCKS = weakref.WeakValueDictionary()
QUERY_SLOTS = threading.BoundedSemaphore(3)
SECURITY_STATE_LOCK = threading.Lock()
SECURITY_PENDING = False
SECURITY_FAILED_AT = 0.0


class SecurityDirectoryPending(ValueError):
    code = "security_directory_warming"


class SecurityDirectoryUnavailable(ValueError):
    code = "security_directory_unavailable"


@contextmanager
def database():
    path = ROOT / "data/history.sqlite"
    path.parent.mkdir(parents=True, exist_ok=True)
    c = sqlite3.connect(path, timeout=30)
    c.execute(
        "CREATE TABLE IF NOT EXISTS evidence(id INTEGER PRIMARY KEY,cache_key TEXT,body TEXT NOT NULL,fetched_at TEXT NOT NULL,expires REAL NOT NULL)"
    )
    c.execute("CREATE INDEX IF NOT EXISTS evidence_key ON evidence(cache_key,id)")
    c.execute(
        "CREATE TABLE IF NOT EXISTS members(id INTEGER PRIMARY KEY,industry TEXT NOT NULL,code TEXT NOT NULL,known_at TEXT NOT NULL,hash TEXT NOT NULL,body TEXT NOT NULL,UNIQUE(industry,hash,known_at))"
    )
    c.execute(
        "CREATE TABLE IF NOT EXISTS watches(industry TEXT PRIMARY KEY,checked_day TEXT,status TEXT,reason TEXT)"
    )
    c.commit()
    os.chmod(path, 0o600)
    try:
        with c:
            yield c
    finally:
        c.close()


def params(value, code=True):
    p = {k: value.get(k) for k in ["start", "end"]}
    for v in p.values():
        if not isinstance(v, str) or dt.date.fromisoformat(v).isoformat() != v:
            raise ValueError("历史日期格式无效")
    start, end = dt.date.fromisoformat(p["start"]), dt.date.fromisoformat(p["end"])
    if start > end or (end - start).days > 366 or end > dt.datetime.now(TZ).date():
        raise ValueError("历史区间须不晚于今天且不超过366天")
    if code:
        if not re.fullmatch(r"\d{6}\.(SH|SZ)", str(value.get("code", ""))):
            raise ValueError("历史源目前只支持沪深证券")
        p["code"] = value["code"]
    return p


@contextmanager
def query_lock(key, timeout):
    # Keep a strong reference while held or awaited; discard idle keys automatically.
    with QUERY_LOCKS_LOCK:
        lock = QUERY_LOCKS.get(key)
        if lock is None:
            lock = threading.Lock()
            QUERY_LOCKS[key] = lock
    if not lock.acquire(timeout=max(0, timeout)):
        raise ValueError("历史查询排队超时")
    try:
        yield
    finally:
        lock.release()


def _query(key, value, timeout=75):
    if key not in [
        "daily",
        "calendar",
        "tencent",
        "actions",
        "securities", "security",
        "announcements",
        "financials",
        "sw_industries", "sw_members", "news_sse", "finance_metrics",
    ]:
        raise ValueError("未接入的历史数据能力")
    if key in {"securities", "sw_industries"}:
        p = {}
    elif key == "security":
        code = value.get("code")
        if not isinstance(code, str) or not re.fullmatch(r"\d{6}\.(SH|SZ)", code):
            raise ValueError("证券身份查询须为明确的沪深代码")
        p = {"code": code}
    elif key == "sw_members":
        names = value.get("names")
        if not isinstance(names, list) or not 1 <= len(names) <= 3 or any(not isinstance(n, str) or not n or len(n) > 100 for n in names):
            raise ValueError("申万每批请选择1至3个独立目录行业")
        p = {"names": sorted(set(names))}
    else:
        p = params(value, key not in {"calendar", "news_sse"})
        if key == "news_sse" and value.get("code"):
            p["code"] = params(value)["code"]
    cache_key = json.dumps([key, p], sort_keys=True)
    deadline = time.monotonic() + max(1, min(120 if key == "securities" else 75, timeout))
    with query_lock(cache_key, deadline - time.monotonic()):
        with database() as c:
            old = c.execute(
                "SELECT body FROM evidence WHERE cache_key=? AND expires>? ORDER BY id DESC LIMIT 1",
                (cache_key, time.time()),
            ).fetchone()
        if old:
            return {**json.loads(old[0]), "reused": True}
        python = os.environ.get("TRADE_HISTORY_PYTHON", sys.executable)
        try:
            if not QUERY_SLOTS.acquire(timeout=max(0, deadline - time.monotonic())):
                raise ValueError("历史查询排队超时")
            try:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise ValueError("历史查询排队超时")
                r = subprocess.run(
                    [python, str(Path(__file__).with_name("history_worker.py"))],
                    input=json.dumps({"key": key, "params": p}),
                    capture_output=True,
                    text=True,
                    encoding="utf8",
                    timeout=remaining,
                    check=True,
                )
            finally:
                QUERY_SLOTS.release()
            response = json.loads(r.stdout)
        except Exception:
            raise ValueError(
                "免费历史数据连接超时或未安装，请检查独立历史环境"
            ) from None
        if not response.get("ok"):
            raise ValueError(response.get("error", "历史数据不足"))
        fetched = dt.datetime.now(dt.timezone.utc).isoformat()
        raw = response["result"]
        items = raw.get("data")
        market_time = (
            items[-1].get("date")
            if isinstance(items, list) and items and isinstance(items[-1], dict)
            else items[-1]
            if key == "calendar" and items
            else None
        )
        result = {
            **raw,
            "market_time": market_time,
            "fetched_at": fetched,
            "coverage": {
                "requested": p,
                "returned_count": len(items)
                if isinstance(items, list)
                else raw.get("record_count"),
                "historical_membership_verified": False,
            },
            "missing": raw.get("missing", []),
        }
        result["sha256"] = hashlib.sha256(
            json.dumps(result, sort_keys=True).encode()
        ).hexdigest()
        with database() as c:
            c.execute(
                "INSERT INTO evidence(cache_key,body,fetched_at,expires) VALUES(?,?,?,?)",
                (cache_key, json.dumps(result), fetched, time.time() + 86400),
            )
        return result


def query(key, value, timeout=75):
    """The full identity directory may take over a minute: warm once off-request."""
    if key != "securities":
        return _query(key, value, timeout)
    global SECURITY_PENDING, SECURITY_FAILED_AT
    cache_key = json.dumps(["securities", {}], sort_keys=True)
    with database() as c:
        old = c.execute(
            "SELECT body FROM evidence WHERE cache_key=? AND expires>? ORDER BY id DESC LIMIT 1",
            (cache_key, time.time()),
        ).fetchone()
    if old:
        return {**json.loads(old[0]), "reused": True}

    def warm():
        global SECURITY_PENDING, SECURITY_FAILED_AT
        try:
            _query("securities", {}, timeout=120)
        except Exception:
            with SECURITY_STATE_LOCK:
                SECURITY_FAILED_AT = time.monotonic()
        finally:
            with SECURITY_STATE_LOCK:
                SECURITY_PENDING = False

    with SECURITY_STATE_LOCK:
        if SECURITY_FAILED_AT and time.monotonic() - SECURITY_FAILED_AT < 60:
            raise SecurityDirectoryUnavailable(
                "证券目录加载失败，稍后重试；未改用其他分类或消耗通达信额度"
            )
        if not SECURITY_PENDING:
            SECURITY_PENDING = True
            threading.Thread(
                target=warm, daemon=True, name="security-directory"
            ).start()
    raise SecurityDirectoryPending(
        "证券目录正在后台加载，首次可能需要约两分钟；请稍后重新检索"
    )


def save_members(data, known_at):
    with database() as c:
        for name, record in data.items():
            if (
                not isinstance(record, dict)
                or not record.get("members")
                or not re.fullmatch(r"881\d{3}\.SH", str(record.get("code", "")))
            ):
                continue
            text = json.dumps(record, sort_keys=True)
            c.execute(
                "INSERT OR IGNORE INTO members(industry,code,known_at,hash,body) VALUES(?,?,?,?,?)",
                (
                    name,
                    record["code"],
                    known_at,
                    hashlib.sha256(text.encode()).hexdigest(),
                    text,
                ),
            )
            if c.execute("SELECT COUNT(*) FROM watches").fetchone()[0] < 10:
                c.execute(
                    "INSERT OR IGNORE INTO watches(industry,status) VALUES(?,?)",
                    (name, "pending"),
                )


def membership(name, as_of):
    stamp = dt.datetime.fromisoformat(as_of)
    if stamp.tzinfo is None:
        raise ValueError("成分查询须指定包含时区的决策时点")
    with database() as c:
        rows = c.execute(
            "SELECT known_at,body FROM members WHERE industry=? ORDER BY id DESC",
            (name,),
        ).fetchall()
    for known, text in rows:
        observed = dt.datetime.fromisoformat(known)
        if (
            observed <= stamp
            and observed.astimezone(TZ).date() == stamp.astimezone(TZ).date()
        ):
            return {
                "data": json.loads(text),
                "source": "通达信真实采集快照",
                "known_at": known,
                "coverage": {
                    "observed_only": True,
                    "effective_change_history_verified": False,
                },
            }
    raise ValueError("该决策时点没有可用通达信行业快照，不能用当前成分补齐")


def status():
    with database() as c:
        sources = [
            {"cache_key": json.loads(k), "fetched_at": t, "versions": n}
            for k, t, n in c.execute(
                "SELECT cache_key,MAX(fetched_at),COUNT(*) FROM evidence GROUP BY cache_key ORDER BY MAX(id) DESC LIMIT 20"
            )
        ]
        snapshots = [
            {
                "industry": n,
                "code": code,
                "first_observed_at": first,
                "last_observed_at": last,
                "count": count,
            }
            for n, code, first, last, count in c.execute(
                "SELECT industry,code,MIN(known_at),MAX(known_at),COUNT(*) FROM members GROUP BY industry,code"
            )
        ]
        watches = [
            dict(zip(["industry", "checked_day", "status", "reason"], r))
            for r in c.execute("SELECT * FROM watches")
        ]
    return {
        "sources": sources,
        "snapshots": snapshots,
        "watches": watches,
        "watch_limit": 10,
        "schedule": "交易日北京时间09:15—09:20，错过不补历史；每天每行业最多一次自动尝试",
        "backtest_available": False,
    }


def start_monitor():
    def loop():
        while True:
            try:
                now = dt.datetime.now(TZ)
                day = now.date().isoformat()
                if now.weekday() < 5 and "09:15" <= now.strftime("%H:%M") <= "09:20":
                    with database() as c:
                        names = [
                            r[0]
                            for r in c.execute(
                                "SELECT industry FROM watches WHERE checked_day IS NULL OR checked_day<>?",
                                (day,),
                            )
                        ]
                    if names:
                        with database() as c:
                            c.executemany(
                                "UPDATE watches SET checked_day=?,status='checking',reason=NULL WHERE industry=?",
                                [(day, n) for n in names],
                            )
                        try:
                            dates = query("calendar", {"start": day, "end": day})[
                                "data"
                            ]
                            if day in dates:
                                from tdx_provider import TDX

                                data = TDX.fetch("industry_members", {"names": names})
                                cached = TDX.cache.get(
                                    ("industry_members", tuple(names))
                                )
                                known = (
                                    dt.datetime.fromtimestamp(
                                        cached[1], dt.timezone.utc
                                    )
                                    if cached
                                    else dt.datetime.now(dt.timezone.utc)
                                )
                                save_members(data, known.isoformat())
                                for n in names:
                                    with database() as c:
                                        c.execute(
                                            "UPDATE watches SET status=?,reason=? WHERE industry=?",
                                            (
                                                "saved" if n in data else "failed",
                                                None if n in data else "该行业成分缺失",
                                                n,
                                            ),
                                        )
                            else:
                                with database() as c:
                                    c.executemany(
                                        "UPDATE watches SET status='skipped',reason='非交易日' WHERE industry=?",
                                        [(n,) for n in names],
                                    )
                        except Exception:
                            with database() as c:
                                c.executemany(
                                    "UPDATE watches SET status='failed',reason='行情或日历获取失败，不填补历史' WHERE industry=?",
                                    [(n,) for n in names],
                                )
                elif now.weekday() < 5 and now.strftime("%H:%M") > "09:20":
                    with database() as c:
                        c.execute(
                            "UPDATE watches SET checked_day=?,status='skipped',reason='错过采集时段，不补采历史' WHERE checked_day IS NULL OR checked_day<>?",
                            (day, day),
                        )
            except Exception:
                pass
            time.sleep(60)

    threading.Thread(target=loop, daemon=True).start()
