"""通达信行情与资金：私有持久配置、串行批量、缓存与失败退避。"""

from __future__ import annotations
import atexit
import datetime as dt
import json
import math
import os
import re
from pathlib import Path
import sys
import threading
import tempfile
import time
from tdx_market import CAPABILITIES, market_code
from tdx_process import SDKProcess

TZ = dt.timezone(dt.timedelta(hours=8))
ROOT = Path(__file__).resolve().parents[1]
CONFIG = ROOT / "data/tdx.json"


def code_of(code):
    c = str(code).split(".")[0]
    if len(c) != 6 or not c.isdigit() or c.startswith(("4", "8", "92")):
        raise ValueError("仅支持沪深A股代码")
    return c + (".SH" if c.startswith("6") else ".SZ")


def source_time(date, clock):
    ts = dt.datetime.strptime(str(date) + str(clock).zfill(6), "%Y%m%d%H%M%S").replace(
        tzinfo=TZ
    )
    now = dt.datetime.now(TZ)
    if ts.date() != now.date() or not 0 <= (now - ts).total_seconds() <= 90:
        raise ValueError("通达信行情源时间过期或无效")
    return ts.strftime("%Y%m%d%H%M%S")


def number(value):
    n = float(value)
    if not math.isfinite(n):
        raise ValueError("通达信数值无效")
    return n


def parse_funds(more, snaps):
    out = {}
    for c, m in (more or {}).items():
        try:
            s = snaps[c]
            at = source_time(m["HqDate"], s["RefreshTime"])
            net = number(m["Zjl_HB"]) * 10000
            amount = number(s["Amount"]) * 10000
            if amount <= 0:
                continue
            out[c[:6]] = {
                "net": net,
                "ratio": round(net / amount * 100, 4),
                "source": "通达信",
                "source_time": at,
                "quote_source_time": at,
                "ratio_method": "通达信主力净流入(万元转元)÷同源当日成交额×100",
                "time_basis": "HqDate + 快照RefreshTime（资金字段没有独立时间戳）",
            }
        except (KeyError, ValueError, TypeError):
            continue
    if not out:
        raise ValueError("通达信资金数据不足")
    return out


class TDXConnectionError(ValueError):
    """Worker transport failed; do not restart it once for every remaining symbol."""


class TDXProvider:
    name = "通达信"
    capabilities = CAPABILITIES | {
        "fund_batch",
        "limit_events",
        "quote_backup",
        "sector_tree",
        "industry_members",
    }

    def __init__(self, config=CONFIG, clock=None, runner=None):
        self.config = Path(config)
        self.lock = threading.RLock()
        self.clock = clock or (lambda: dt.datetime.now(TZ))
        self.runner = runner or self._run
        self.worker = SDKProcess([sys.executable, str(Path(__file__).with_name("tdx_worker.py")), "--serve"])
        self.cache = {}
        self.sdk_invocations = 0
        self.unknown_invocations = 0
        self._deadline = None
        self.retry_at = 0
        self.market_retry = {}
        self.daily_retry_at = 0
        self.last_test = None
        self.trade_day = None
        self._config = self._read()

    def _read(self):
        try:
            data = json.loads(self.config.read_text())
            return (
                data
                if isinstance(data, dict) and isinstance(data.get("token", ""), str)
                else {}
            )
        except (OSError, ValueError):
            return {}

    def supports(self, key):
        return key in self.capabilities

    def available(self):
        return bool(self._config.get("token"))

    def status(self):
        return {
            "configured": self.available(),
            "message": "已配置" if self.available() else "未配置通达信 Token",
            "last_test": self._config.get("last_test"),
        }

    def redact(self, text):
        import re

        s = str(text)
        token = self._config.get("token")
        if token:
            s = s.replace(token, "[已隐藏]")
        return re.sub(r'TDX-[^\s"\'<>]+', "TDX-***", s)

    def _write(self):
        self.config.parent.mkdir(parents=True, exist_ok=True)
        fd, name = tempfile.mkstemp(prefix=".tdx-", dir=self.config.parent)
        tmp = Path(name)
        try:
            with os.fdopen(fd, "w") as f:
                json.dump(self._config, f)
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp, self.config)
        finally:
            tmp.unlink(missing_ok=True)

    def save(self, token):
        if (
            not isinstance(token, str)
            or not token.strip()
            or len(token) > 512
            or not re.fullmatch(r"[A-Za-z0-9_.:-]+", token.strip())
        ):
            raise ValueError("请输入有效的通达信 Token")
        with self.lock:
            previous = self._config
            self._config = {"token": token.strip()}
            try:
                self._write()
            except Exception:
                self._config = previous
                raise ValueError("通达信配置保存失败") from None
            self.cache.clear()
            self.retry_at = 0
            self.market_retry.clear()
            self.daily_retry_at = 0
            self.worker.close()
            try:
                self.runner("configure", {})
            except Exception:
                return dict(self.status(), message="已保存；SDK尚不可用，安装后可测试")
            return self.status()

    def trading(self):
        now = self.clock()
        hm = now.strftime("%H:%M:%S")
        if now.weekday() >= 5 or not (
            "09:30:00" <= hm <= "11:30:00" or "13:00:00" <= hm <= "15:00:00"
        ):
            return False
        if self.trade_day is not None:
            try:
                return now.strftime("%Y-%m-%d") in self.trade_day()
            except Exception:
                return False
        return False

    def test(self):
        with self.lock:
            at = time.time()
            if not self.available():
                return self.status()
            if at < self.market_retry.get("quote", 0):
                return dict(self.status(), message="失败退避中，请稍后测试")
            else:
                try:
                    q = self.fetch("quote", {"code": "600000", "force": True})
                    self._config["last_test"] = {
                        "ok": True,
                        "checked_at": at,
                        "message": "连接成功",
                        "source": "通达信",
                        "source_time": q["time"],
                    }
                except Exception:
                    self.market_retry["quote"] = at + 60
                    self._config["last_test"] = {
                        "ok": False,
                        "checked_at": at,
                        "message": "通达信连接失败或数据不足",
                    }
            self._write()
            return self.status()

    def fetch(self, key, params):
        with self.lock:
            if key in CAPABILITIES:
                return self._market_fetch(key, params)
            if not self.available() or (
                key not in ("sector_tree", "industry_members") and not self.trading()
            ):
                raise ValueError("通达信未配置或不在交易时段")
            if key == "limit_events" and params.get("date") not in (
                None,
                self.clock().strftime("%Y-%m-%d"),
            ):
                raise ValueError("通达信只补充当天涨停数据")
            now = time.time()
            if key == "fund_batch":
                codes = [code_of(c) for c in params.get("codes", [])]
                missing = [
                    c
                    for c in codes
                    if now - self.cache.get(("fund", c), ({}, 0))[1] >= 45
                ]
                if missing:
                    if now < self.retry_at:
                        raise ValueError("通达信失败退避中")
                    try:
                        result = self.runner(key, {"codes": missing})
                        for c in missing:
                            self.cache[("fund", c)] = (result.get(c[:6]), time.time())
                    except Exception:
                        self.retry_at = now + 60
                        raise ValueError("通达信资金数据不足") from None
                result = {
                    c[:6]: self.cache[("fund", c)][0]
                    for c in codes
                    if ("fund", c) in self.cache
                    and self.cache[("fund", c)][0] is not None
                    and now - self.cache[("fund", c)][1] < 45
                }
                if not result:
                    raise ValueError("通达信资金数据不足")
                return result
            ck = (
                key,
                tuple(params.get("names", []))
                if key == "industry_members"
                else params.get("code"),
            )
            if ck in self.cache and now - self.cache[ck][1] < 45:
                return self.cache[ck][0]
            if now < self.retry_at:
                raise ValueError("通达信失败退避中")
            try:
                result = self.runner(key, params)
                self.cache[ck] = (result, time.time())
                return result
            except Exception:
                self.retry_at = now + 60
                raise ValueError("通达信连接失败或数据不足") from None

    def daily_batch(self, codes, force=False):
        codes = list(dict.fromkeys(codes))
        out = {code: [] for code in codes}
        with self.lock:
            if not self.available():
                raise ValueError("通达信未配置")
            if time.monotonic() < self.daily_retry_at:
                return out
        for start in range(0, len(codes), 20):
            batch = codes[start : start + 20]
            with self.lock:
                if time.monotonic() < self.daily_retry_at:
                    break
                try:
                    values = self._market_fetch(
                        "daily_batch",
                        {"codes": batch, "days": 60, "adjust": "front", "force": force},
                    )
                    if not any(values.values()):
                        raise ValueError("本批日K全部缺失")
                except Exception:
                    self.daily_retry_at = time.monotonic() + 60
                    break
                out.update({code: values.get(code, []) for code in batch})
        return out

    @staticmethod
    def _market_key(key, params):
        return ("market", key, json.dumps(
            {k: v for k, v in params.items() if k != "force"}, sort_keys=True
        ))

    def _daily_batch(self, params):
        codes = list(dict.fromkeys(market_code(c) for c in params.get("codes", [])))
        previous = self._deadline
        self._deadline = time.monotonic() + 20
        result, stamps = {}, []
        try:
            for code in codes:
                single = {k: v for k, v in params.items() if k != "codes"}
                single["code"] = code
                # Cache hits remain readable even after the upstream time budget expires.
                try:
                    bars = self._market_fetch("daily", single)
                    result[code[:6]] = bars
                    stamps.append(self.cache[self._market_key("daily", single)][1])
                except ValueError:
                    result[code[:6]] = []
            self.cache[self._market_key("daily_batch", params)] = (
                result, min(stamps) if stamps else time.time()
            )
            return result
        finally:
            self._deadline = previous

    def _market_fetch(self, key, params):
        if not self.available():
            raise ValueError("请先配置通达信 Token")
        if key == "daily_batch":
            return self._daily_batch(params)
        if key == "daily":
            params = {**params, "code": market_code(params["code"])}
        now = time.time()
        force = bool(params.get("force"))
        if key in ("quote", "quotes"):
            codes = list(
                dict.fromkeys(
                    market_code(c) for c in (params.get("codes") or [params["code"]])
                )
            )
            result, missing = {}, []
            for c in codes:
                value, at = self.cache.get(("quote", c), (None, 0))
                if (
                    value
                    and not force
                    and now - at < 15
                    and (key == "quotes" or value.get("name") != c[:6])
                ):
                    result[c[:6]] = value
                else:
                    missing.append(c)
            if missing:
                if now < self.market_retry.get("quote", 0):
                    raise ValueError("通达信报价重试等待中")
                try:
                    values = self.runner("quotes", {**params, "codes": missing})
                    for c in missing:
                        if values.get(c[:6]):
                            self.cache[("quote", c)] = (values[c[:6]], time.time())
                            result[c[:6]] = values[c[:6]]
                except Exception:
                    self.market_retry["quote"] = now + 60
                    raise ValueError("通达信报价连接失败或数据不足") from None
            if not result:
                raise ValueError("通达信未返回有效报价")
            return result.get(codes[0][:6]) if key == "quote" else result
        cache_key = self._market_key(key, params)
        value, at = self.cache.get(cache_key, (None, 0))
        ttl = 30 if key in ("minute", "gainers") else 300
        if value is not None and not force and now - at < ttl:
            return value
        if now < self.market_retry.get(cache_key, 0):
            raise ValueError("通达信取数重试等待中")
        if key == "daily" and time.monotonic() < self.daily_retry_at:
            raise ValueError("通达信日K连接重试等待中")
        if self._deadline is not None and time.monotonic() >= self._deadline:
            raise ValueError("通达信批次取数时间已用完")
        try:
            value = self.runner(key, params)
            if not value:
                raise ValueError("无数据")
            self.cache[cache_key] = (value, time.time())
            return value
        except Exception as error:
            self.market_retry[cache_key] = now + 60
            if key == "daily" and (isinstance(error, TDXConnectionError) or not isinstance(error, ValueError)):
                self.daily_retry_at = time.monotonic() + 60
            raise ValueError("通达信" + key + "数据不足或连接失败") from None

    def _run(self, key, params):
        req = {"key": key, "params": params, "config": str(self.config)}
        timeout = 20 if self._deadline is None else self._deadline - time.monotonic()
        if timeout <= 0:
            raise ValueError("通达信批次取数时间已用完")
        try:
            data = self.worker.call(req, timeout=timeout)
        except Exception:
            self.unknown_invocations += 1
            raise TDXConnectionError("通达信SDK调用失败或超时") from None
        self.sdk_invocations += sum(data.get("sdk_invocations", {}).values())
        if data.get("error"):
            self.worker.close()
            raise ValueError("通达信返回数据不足")
        return data["data"]


TDX = TDXProvider()

atexit.register(TDX.worker.shutdown)
