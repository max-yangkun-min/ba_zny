#!/usr/bin/env python3
"""
数据源适配层（Data Source Adapter Layer）
================================================

设计目标
--------
把"业务逻辑"和"数据从哪来"解耦。业务函数只管要数据，不关心底层是免费公开接口
还是付费授权接口（iFinD）；将来接 iFinD 只需在此文件补一个 Adapter 实现，
业务代码零改动。

三层结构
--------
    Provider（提供者）      具体数据源实现，如 FreeProvider / IFinDProvider
         ↓
    Registry（注册表）      按优先级排列的 Provider 列表 + 健康检查
         ↓
    Router（路由）          对外统一入口：按顺序调用，失败自动降级，记录来源与耗时

调用方（现有业务函数）只需把
    http_get(url)
改成
    datasource.get("sector_dict") 之类，或继续用 http_get 由本层透明接管。

环境变量
--------
    GAPUP_DATASOURCE        主数据源：auto(默认) / free / ifind
    IFIND_REFRESH_TOKEN     iFinD refresh_token（长期有效）
    IFIND_ENABLED           =1 时启用 iFinD（拿到账号后设置）

作者：Blade Agent    创建：2026-10-06
"""

from __future__ import annotations

import math
import datetime
import os
import time
import json
import threading
import urllib.request
import urllib.error
from typing import Any, Callable, Optional


# ============================================================
# 数据源状态记录（用于可观测：谁提供的数据、耗时多少、是否降级）
# ============================================================


class SourceStats:
    """记录各数据源的调用情况，供 /api/gap-up/datasource-status 查询。"""

    def __init__(self):
        self._lock = threading.Lock()
        self.data: dict[str, dict] = {}

    def record(self, source: str, key: str, ok: bool, ms: float, err: str = ""):
        with self._lock:
            s = self.data.setdefault(
                source,
                {
                    "calls": 0,
                    "ok": 0,
                    "fail": 0,
                    "last_ms": 0.0,
                    "last_key": "",
                    "last_error": "",
                    "last_ts": 0.0,
                },
            )
            s["calls"] += 1
            if ok:
                s["ok"] += 1
            else:
                s["fail"] += 1
                s["last_error"] = err[:200]
            s["last_ms"] = round(ms, 1)
            s["last_key"] = key
            s["last_ts"] = time.time()

    def snapshot(self) -> dict:
        with self._lock:
            return json.loads(json.dumps(self.data))


STATS = SourceStats()


# ============================================================
# Provider 基类
# ============================================================


class Provider:
    """数据源抽象基类。子类实现 fetch()，并声明自己支持哪些能力。"""

    name = "base"

    #: 该源支持的能力名（capability）集合
    capabilities: set[str] = set()

    def available(self) -> bool:
        """该源当前是否可用（如凭据是否配置、网络是否通）。"""
        return False

    def fetch(self, key: str, params: dict) -> Any:
        """取数据。不支持的能力应抛 NotImplementedError。"""
        raise NotImplementedError

    def supports(self, key: str) -> bool:
        return key in self.capabilities


# ============================================================
# Free Provider：现有免费公开接口（腾讯/新浪/东财）
#
# 说明：这个 Provider 不自己实现抓取，而是回调业务模块里已有的 http_get
#       ——因为现有 5159 行的 gap_up_data.py 已经把这套免费接口调通了，
#       适配层的职责是"编排与降级"，不是重写它们。
# ============================================================


class FreeProvider(Provider):
    """免费公开接口。实际抓取由注入的 callable 完成（指向现有业务函数）。"""

    name = "free"

    def __init__(self, dispatch: dict[str, Callable[[dict], Any]]):
        # dispatch: capability -> 调用现有业务函数的 lambda
        self._dispatch = dispatch or {}
        self.capabilities = set(self._dispatch.keys())

    def available(self) -> bool:
        return True  # 免费源始终"以为"可用，真失败由 Router 捕获

    def fetch(self, key: str, params: dict) -> Any:
        fn = self._dispatch.get(key)
        if fn is None:
            raise NotImplementedError(f"free provider 不支持 {key}")
        return fn(params)


# ============================================================
# iFinD Provider：同花顺数据接口（付费授权）
#
# 官方 HTTP 接口（quantapi.51ifind.com），鉴权：
#     refresh_token（长期）→ get_access_token → access_token（7天，最多绑20个IP）
#
# 真实取数需先申请账号。未配置凭据时 available() 返回 False，
# Router 会自动跳过本源、走下一个源，不影响现有功能。
# ============================================================


class IFinDProvider(Provider):
    name = "ifind"

    BASE = "https://quantapi.51ifind.com/api/v1"

    #: iFinD 能覆盖的能力（对应你三个痛点：板块/全市场/实时+历史）
    # 只声明当前真正实现的接口，不把TODO当已接通。
    capabilities = {"gainers", "quote", "kline", "wencai"}

    def __init__(self, refresh_token: str = "", enabled: bool = False):
        self.refresh_token = (refresh_token or "").strip()
        self._enabled = bool(enabled)
        self._access_token: str = ""
        self._token_expire: float = 0.0
        self._lock = threading.Lock()

    # ---------- 可用性 ----------
    def available(self) -> bool:
        return self._enabled and bool(self.refresh_token)

    # ---------- Token 管理 ----------
    def _get_access_token(self, force: bool = False) -> str:
        """access_token 有效期 7 天；缓存到内存，过期前 1 小时自动续。"""
        now = time.time()
        with self._lock:
            if not force and self._access_token and now < self._token_expire - 3600:
                return self._access_token
            url = f"{self.BASE}/get_access_token"
            req = urllib.request.Request(
                url,
                headers={
                    "Content-Type": "application/json",
                    "refresh_token": self.refresh_token,
                },
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=15) as r:
                data = json.loads(r.read().decode("utf-8", errors="ignore"))
            tok = ((data or {}).get("data") or {}).get("access_token") or ""
            if not tok:
                raise RuntimeError(f"iFinD 未返回 access_token: {str(data)[:200]}")
            self._access_token = tok
            self._token_expire = now + 7 * 24 * 3600
            return tok

    def _post(self, endpoint: str, payload: dict, timeout: float = 20.0) -> dict:
        tok = self._get_access_token()
        req = urllib.request.Request(
            f"{self.BASE}/{endpoint}",
            data=json.dumps(payload).encode("utf-8"),
            headers={"Content-Type": "application/json", "access_token": tok},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.loads(r.read().decode("utf-8", errors="ignore"))

    # ---------- 取数 ----------
    def fetch(self, key: str, params: dict) -> Any:
        if not self.available():
            raise RuntimeError("iFinD 未启用或未配置 refresh_token")

        # 全市场行情：专题报表拿全部A股代码 → 实时行情批量取
        if key == "gainers":
            return self._fetch_gainers(params)
        if key == "sector_dict":
            return self._fetch_sector_dict(params)
        if key == "sector_members":
            return self._fetch_sector_members(params)
        if key == "quote":
            return self._fetch_quote(params)
        if key == "kline":
            return self._fetch_kline(params)
        if key == "wencai":
            return self._fetch_wencai(params)

        raise NotImplementedError(
            f"iFinD provider 暂未实现 {key}（接口已预留，按官方文档补 payload 即可）"
        )

    # --- 各能力的实现（payload 依据官方示例；拿到账号后可实测微调）---

    def _fetch_gainers(self, params: dict) -> list:
        """全市场实时行情（替代免费涨幅榜的 60 只截断）。"""
        limit = int(params.get("limit") or 100)
        # 1) 报表取全部A股代码
        rp = self._post(
            "data_pool",
            {
                "reportname": "p03291",
                "functionpara": {
                    "date": time.strftime("%Y%m%d"),
                    "blockname": "001005010",
                    "iv_type": "allcontract",
                },
                "outputpara": "p03291_f001,p03291_f002,p03291_f003,p03291_f004",
            },
        )
        codes = (((rp or {}).get("tables") or [{}])[0].get("table") or {}).get(
            "p03291_f002"
        ) or []
        if not codes:
            raise RuntimeError("iFinD 未取到全市场代码")
        out = []
        # 2) 分批取实时行情（每批 200 只，避免超时）
        for i in range(0, len(codes), 200):
            batch = codes[i : i + 200]
            rq = self._post(
                "real_time_quotation",
                {
                    "codes": ",".join(batch),
                    "indicators": "latest,changeRatio,volume,amount,turnoverRatio",
                },
            )
            rows = ((rq or {}).get("tables") or [{}])[0].get("table") or {}
            n = len(rows.get("thscode") or [])
            for j in range(n):
                out.append(
                    {
                        "code": str(rows["thscode"][j])[:6],
                        "last": rows.get("latest", [0] * n)[j],
                        "pct": rows.get("changeRatio", [0] * n)[j],
                        "hybk": "",  # 行业归属由 iFinD 基础数据补充
                        "source": "ifind",
                    }
                )
        out.sort(key=lambda x: -(x.get("pct") or 0))
        return out[:limit]

    def _fetch_sector_dict(self, params: dict) -> dict:
        """板块分类全量（同花顺行业+概念+细分）。"""
        # 同花顺板块体系在专题报表里；具体 blockname 编码需在超级命令查得后补全
        raise NotImplementedError("sector_dict 需先查超级命令确认 blockname 编码后补全")

    def _fetch_sector_members(self, params: dict) -> list:
        raise NotImplementedError(
            "sector_members 需先查超级命令确认 blockname 编码后补全"
        )

    def _fetch_quote(self, params: dict) -> dict:
        code = params.get("code", "")
        rq = self._post(
            "real_time_quotation",
            {"codes": code, "indicators": "latest,changeRatio,volume,amount"},
        )
        rows = ((rq or {}).get("tables") or [{}])[0].get("table") or {}
        return {
            "code": code,
            "last": (rows.get("latest") or [0])[0],
            "pct": (rows.get("changeRatio") or [0])[0],
            "source": "ifind",
        }

    def _fetch_kline(self, params: dict) -> list:
        code = params.get("code", "")
        days = int(params.get("days") or 60)
        end = time.strftime("%Y-%m-%d")
        start = time.strftime(
            "%Y-%m-%d", time.localtime(time.time() - days * 2 * 86400)
        )
        hq = self._post(
            "cmd_history_quotation",
            {
                "codes": code,
                "indicators": "open,high,low,close,volume,amount",
                "startdate": start,
                "enddate": end,
                "functionpara": {"Fill": "Blank"},
            },
        )
        rows = ((hq or {}).get("tables") or [{}])[0].get("table") or {}
        n = len(rows.get("time") or [])
        return [
            {
                "date": rows["time"][j],
                "open": rows.get("open", [0] * n)[j],
                "high": rows.get("high", [0] * n)[j],
                "low": rows.get("low", [0] * n)[j],
                "close": rows.get("close", [0] * n)[j],
                "volume": rows.get("volume", [0] * n)[j],
            }
            for j in range(n)
        ]

    def _fetch_wencai(self, params: dict) -> Any:
        """i问财自然语言选股（官方称不消耗流量）。"""
        q = params.get("query", "")
        r = self._post(
            "smart_stock_picking",
            {"searchstring": q, "searchtype": params.get("type", "stock")},
        )
        return (r or {}).get("data")


# ============================================================
# Router：统一入口，按优先级路由 + 自动降级
# ============================================================


class DataSourceRouter:
    """
    对外统一取数入口。

    使用方式：
        router = DataSourceRouter([ifind_provider, free_provider])
        data = router.get("gainers", {"limit": 60})   # 自动选源、失败降级
    """

    def __init__(self, providers: list[Provider]):
        # 注意：providers 按优先级排列，靠前的优先
        self.providers = [p for p in providers if p is not None]
        self._status_lock = threading.Lock()
        self._status_cache = None

    def get(self, key: str, params: Optional[dict] = None) -> Any:
        params = params or {}
        errors = []
        for p in self.providers:
            if not p.supports(key):
                continue
            if not p.available():
                continue
            t0 = time.time()
            try:
                val = p.fetch(key, params)
                validate_data(key, val)
                STATS.record(p.name, key, True, (time.time() - t0) * 1000)
                return val
            except NotImplementedError:
                # 该源声明支持但尚未实现，跳过（不计为故障）
                continue
            except Exception as e:
                STATS.record(p.name, key, False, (time.time() - t0) * 1000, str(e))
                errors.append(f"{p.name}: {e}")
                continue
        raise RuntimeError(
            f"所有数据源均未能提供 {key}。"
            + ("错误：" + " | ".join(errors) if errors else "（无可用源支持该能力）")
        )

    def status(self) -> dict:
        with self._status_lock:
            if (
                self._status_cache
                and time.time() - self._status_cache["checked_at"] < 60
            ):
                return self._status_cache
            return self._refresh_status()

    def _refresh_status(self):
        providers = []
        for p in self.providers:
            configured = p.available()
            probe = {"ok": False, "source_time": None, "source": None}
            if configured and p.supports("quote"):
                start = time.time()
                try:
                    val = p.fetch("quote", {"code": "600519", "force": True})
                    validate_data("quote", val)
                    probe.update(
                        ok=True,
                        source_time=val.get("time"),
                        source=val.get("source") or p.name,
                    )
                    STATS.record(
                        p.name, "quote-probe", True, (time.time() - start) * 1000
                    )
                except Exception as e:
                    probe["error"] = str(e)[:200]
                    STATS.record(
                        p.name,
                        "quote-probe",
                        False,
                        (time.time() - start) * 1000,
                        str(e),
                    )
            providers.append(
                {
                    **(p.status() if p.name == "通达信" else {}),
                    "name": p.name,
                    "configured": configured,
                    "available": probe["ok"],
                    "capabilities": sorted(p.capabilities),
                    "probe": probe,
                }
            )
        self._status_cache = {
            "providers": providers,
            "stats": STATS.snapshot(),
            "checked_at": time.time(),
            "mode": os.environ.get("GAPUP_DATASOURCE", "auto"),
        }
        return self._status_cache


def validate_data(key, val):
    if val is None or val == [] or val == {}:
        raise ValueError("数据为空，切换备用源")
    if isinstance(val, dict) and (val.get("error") or val.get("data_insufficient")):
        raise ValueError("数据错误或字段不全，切换备用源")
    if key == "quote":
        if not isinstance(val, dict):
            raise ValueError("报价格式错误")
        for field in ("last", "high", "prev_close"):
            v = val.get(field)
            if not isinstance(v, (int, float)) or not math.isfinite(v) or v <= 0:
                raise ValueError("报价关键字段不足：" + field)
        raw = str(val.get("time") or "")
        try:
            ts = datetime.datetime.strptime(raw, "%Y%m%d%H%M%S").replace(
                tzinfo=datetime.timezone(datetime.timedelta(hours=8))
            )
        except ValueError:
            raise ValueError("报价源时间缺失")
        age = time.time() - ts.timestamp()
        # 休市仍可显示最近交易数据；实时信号另有60秒门禁。
        if age < 0 or age > 12 * 86400:
            raise ValueError("报价时间超出回退年龄上限")
    if key == "calendar":
        if not isinstance(val, list):
            raise ValueError("交易日历格式错误")
        for date in val:
            datetime.datetime.strptime(date, "%Y-%m-%d")
        return
    if isinstance(val, list) and any(
        not isinstance(v, dict) or v.get("error") for v in val
    ):
        raise ValueError("列表数据不全")


# ============================================================
# 单例装配
# ============================================================

_router: Optional[DataSourceRouter] = None


def build_router(free_dispatch: dict[str, Callable[[dict], Any]]) -> DataSourceRouter:
    """构建路由。free_dispatch 由 gap_up_data 注入（指向现有业务函数）。"""
    mode = os.environ.get("GAPUP_DATASOURCE", "auto").lower()
    ifind = IFinDProvider(
        refresh_token=os.environ.get("IFIND_REFRESH_TOKEN", ""),
        enabled=os.environ.get("IFIND_ENABLED", "") in ("1", "true", "yes"),
    )
    free = FreeProvider(free_dispatch)

    if mode == "ifind":
        providers = [ifind, free]  # iFinD 优先，失败回退免费源
    elif mode == "free":
        providers = [free]  # 只用免费源
    else:
        providers = [
            ifind,
            free,
        ]  # auto：iFinD 未配置时 available()=False，自动落到 free

    from tdx_provider import TDX

    # A 股行情固定通达信，不受旧免费源/iFinD 模式影响。
    for provider in providers:
        provider.capabilities = provider.capabilities - {"quote", "gainers", "kline"}
    providers.insert(0, TDX)
    return DataSourceRouter(providers)


def init(free_dispatch: dict[str, Callable[[dict], Any]]) -> DataSourceRouter:
    global _router
    _router = build_router(free_dispatch)
    return _router


def get_router() -> Optional[DataSourceRouter]:
    return _router
