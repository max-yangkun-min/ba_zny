#!/usr/bin/env python3
"""
次日高开推荐系统 —— 实时数据 HTTP 服务
前端通过 Vite 代理调用 /api/gap-up/*，Blade Agent 沙盒直接 Bash 调 gap-up-data。

用法：
  python gap_up_server.py [端口]    默认 8766
"""

import sys
import json
import time
import threading
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import gap_up_data as gud
from user_security import install as install_security

# 结果缓存（默认 10s，避免并发重复抓；带 fresh= 参数时强制重新抓取）
_cache: dict = {}
_lock = threading.Lock()
CACHE_TTL = 10


def cached(key: str, fn, force: bool = False):
    now = time.time()
    if not force:
        with _lock:
            if key in _cache and now - _cache[key][1] < CACHE_TTL:
                return _cache[key][0]
    val = fn()
    with _lock:
        _cache[key] = (val, time.time())
    return val


def fix_cjk(s: str) -> str:
    """修复 query 参数中的中文乱码。

    背景：早期前端未对中文做 URL 编码时，经 parse_qs 会得到 'åå¯¼ä½' 这类
    UTF-8 字节被 latin1 误读的乱码，需要还原。

    2026-10-07 修复 P1 bug：原实现只要字符串含非 ASCII 字符就尝试 latin1→utf-8
    还原，会误伤正常中文——如 'CPO / 光模块' 被截成 'CPO / '（中文全部丢失），
    导致含空格/符号的板块名在 HTTP 层静默变成空。现在只在确认命中乱码特征时才还原。
    """
    if not s:
        return s
    # 已是合法 UTF-8 中文（无替换符、无 latin1 乱码特征）→ 原样返回
    if "\ufffd" not in s:
        # 乱码特征：大量 Latin-1 补充区字符（如 å/¯/¼/ä 这类高位单字节被当成字符）
        _latinish = sum(1 for c in s if 0xA0 <= ord(c) <= 0xFF)
        _cjk = sum(1 for c in s if 0x4E00 <= ord(c) <= 0x9FFF)
        if _cjk > 0 and _latinish == 0:
            return s  # 正常中文，直接返回，不做任何还原
        if _latinish == 0:
            return s  # 纯 ASCII / 不含可疑字符
    # 乱码特征：出现 \x 转义序列
    if "\\x" in s:
        try:
            return s.encode("latin1", errors="ignore").decode("utf-8", errors="ignore")
        except Exception:
            pass
    # GBK 误读 UTF-8（如 半→°ë°è）：仅当还原后不再含乱码且结果与原串不同才采用
    try:
        _fixed = s.encode("latin1", errors="ignore").decode("utf-8", errors="ignore")
        # 还原结果必须“更像正常中文”才采纳：无替换符且中文变多
        if _fixed and "\ufffd" not in _fixed:
            _cjk_new = sum(1 for c in _fixed if 0x4E00 <= ord(c) <= 0x9FFF)
            _cjk_old = sum(1 for c in s if 0x4E00 <= ord(c) <= 0x9FFF)
            if _cjk_new > _cjk_old:
                return _fixed
    except Exception:
        pass
    return s


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass  # 静默

    def _json(self, obj, code=200):
        if code == 200 and obj is None:
            obj, code = {"error": "数据源未返回有效数据"}, 503
        elif code == 200 and isinstance(obj, dict) and obj.get("error"):
            code = 502
        from tdx_provider import TDX

        body = TDX.redact(json.dumps(obj, ensure_ascii=False, allow_nan=False)).encode(
            "utf-8"
        )
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        """POST：一键应用规则配置 / 批量校验推荐记录的次日窗口命中结果（P1 标签回写）"""
        try:
            path = self.path.split("?")[0].rstrip("/")
            if path.startswith("/api/gap-up/tdx/"):
                origin = self.headers.get("Origin")
                origin_host = urllib.parse.urlsplit(origin).hostname if origin else None
                host = urllib.parse.urlsplit(
                    "http://" + self.headers.get("Host", "")
                ).hostname
                loopback = {"localhost", "127.0.0.1", "::1"}
                if (
                    origin_host
                    and origin_host != host
                    and not (origin_host in loopback and host in loopback)
                ):
                    self._json({"error": "仅允许本站配置请求"}, 403)
                    return
            length = int(self.headers.get("Content-Length") or 0)
            if not 0 <= length <= 8192 and path.startswith("/api/gap-up/tdx/"):
                self._json({"error": "请求过大"}, 413)
                return
            body = json.loads(self.rfile.read(length).decode("utf-8")) if length else {}
            if not isinstance(body, dict):
                self._json({"error": "body 必须为 JSON 对象"}, 400)
                return
            if path == "/api/gap-up/v2/history/query":
                if self.user["role"] != "admin":
                    self._json({"error": "仅管理员可预取历史资料"}, 403)
                    return
                from historical_data import query

                try:
                    self._json(query(body.get("key"), body.get("params") or {}))
                except ValueError as error:
                    self._json({"error": str(error)}, 422)
                return
            if path == "/api/gap-up/v2/query":
                from v2_data import query

                try:
                    self._json(query(body))
                except ValueError as error:
                    from tdx_provider import TDX

                    self._json(
                        {"error": TDX.redact(str(error)), "data_insufficient": True},
                        422,
                    )
                except Exception:
                    self._json(
                        {
                            "error": "通达信所需数据不可用，无法补写结果",
                            "data_insufficient": True,
                        },
                        503,
                    )
                return
            path = self.path.split("?")[0].rstrip("/")
            if path in ("/api/gap-up/tdx/config", "/api/gap-up/tdx/test"):
                from tdx_provider import TDX

                try:
                    out = (
                        TDX.save(body.get("token"))
                        if path.endswith("config")
                        else TDX.test()
                    )
                    with _lock:
                        _cache.clear()
                    if gud._DATASOURCE_ROUTER:
                        gud._DATASOURCE_ROUTER._status_cache = None
                    self._json(out)
                except Exception:
                    self._json(
                        {"error": "通达信配置失败，请检查输入和持久目录权限"}, 400
                    )
                return
            # P1（2026-09-13 v74）：批量校验推荐记录的次日 9:30-9:50 窗口命中结果，产出可回写标签。
            # body: {items: [{id, date, picks: [...]}], date?: "YYYY-MM-DD", fresh?: true}
            if path == "/api/gap-up/verify-windows":
                items = body.get("items") or []
                if not isinstance(items, list):
                    self._json({"error": "items 必须为数组"}, 400)
                    return
                # 只校验有 id 的记录，最多 200 条（防止全量拉行拖垮接口）
                norm = [
                    {
                        "id": it.get("id"),
                        "date": it.get("date"),
                        "picks": it.get("picks") or [],
                    }
                    for it in items
                    if isinstance(it, dict) and it.get("id")
                ][:200]
                out = gud.verify_recommendation_windows(
                    norm, force=bool(body.get("fresh")), date=body.get("date")
                )
                self._json(out)
                return
            if path == "/api/gap-up/rules-config/reset":
                self._json(gud.reset_rules_config())
                return
            if path != "/api/gap-up/rules-config":
                self._json({"error": "未知写入路径"}, 404)
                return
            out = gud.save_rules_config(body)
            self._json(out)
        except Exception as e:
            self._json({"error": f"POST 处理失败: {e}"}, 500)

    def do_GET(self):
        # 解析查询参数：?fresh=<时间戳> 表示本次请求强制绕过缓存重新抓取；
        # 注意 keep_blank_values=True：`?reset` 这类无值参数默认会被 parse_qs 丢弃，导致分支永不生效
        query = urllib.parse.parse_qs(
            urllib.parse.urlsplit(self.path).query, keep_blank_values=True
        )
        force = "fresh" in query
        path = self.path.split("?")[0].rstrip("/")
        try:
            if path == "/api/gap-up/v2/history/status":
                if self.user["role"] != "admin":
                    self._json({"error": "仅管理员可查看历史资料缓存"}, 403)
                    return
                from historical_data import status

                self._json(status())
                return
            if path == "/api/gap-up/tdx/config":
                from tdx_provider import TDX

                self._json(TDX.status())
                return
            if path == "/api/gap-up/rules-config" and "reset" in query:
                self._json(
                    {"error": "重置必须 POST /api/gap-up/rules-config/reset"}, 405
                )
                return
            if path == "/api/gap-up/trading-calendar":
                out = {
                    "days": gud._trading_days(),
                    "source": "上证指数实际日K",
                    "checked_at": time.time(),
                }
            elif path == "/api/gap-up/v2/industry-tree":
                from v2_data import industry_tree

                out = cached("v2-industry-tree", industry_tree, force)
            elif path == "/api/gap-up/industry-tree":
                from industry_catalog import group_catalog

                catalog = gud.fetch_ths_industries(force)
                out = dict(catalog, groups=group_catalog(catalog.get("nodes", [])))
            elif path in ("/api/gap-up/all", "/api/gap-up"):
                out = cached("all", lambda: gud.fetch_all(force=force), force)
            elif path == "/api/gap-up/market-temp":
                out = cached(
                    "market", lambda: gud.fetch_market_temp(force=force), force
                )
            elif path == "/api/gap-up/sector-flow":
                out = cached(
                    "sector", lambda: gud.fetch_sector_flow(force=force), force
                )
            elif path == "/api/gap-up/gainers":
                out = cached(
                    "gainers", lambda: gud.fetch_gainers(60, force=force), force
                )
            elif path == "/api/gap-up/news":
                out = cached("news", lambda: gud.fetch_news(force=force), force)
            elif path == "/api/gap-up/sector-dict":
                out = cached("dict", gud.fetch_sector_dict, force)
            elif path == "/api/gap-up/datasource-status":
                # 2026-10-06 适配层：查看各数据源可用性与调用统计（故障排查用）
                out = gud.router_status()
            elif path == "/api/gap-up/sector-list":
                # 2026-08-24：东财全部板块列表（行业+概念），供前端板块分类器过滤
                out = cached(
                    "sector_list", lambda: gud.fetch_sector_list(force=force), force
                )
            elif path == "/api/gap-up/weekly-analyze":
                # 2026-08-24：周度总结分析（周六自动/手动），涨停池+涨幅榜+板块资金候选池
                # 统计各维度信号胜率 + 候选池画像，供 AI 生成周度总结报告
                out = cached(
                    "week_analyze", lambda: gud.fetch_week_analyze(force=force), force
                )
            elif path == "/api/gap-up/sector-members-by-name":
                names = query.get("names", [""])
                ns = [fix_cjk(n) for n in names[0].split(",") if n.strip()]
                out = cached(
                    "smn_" + "|".join(ns),
                    lambda: gud.fetch_sector_members_by_names(ns, force=force),
                    force,
                )
            elif path == "/api/gap-up/pool-analyze":
                # 全量板块分析：选中板块全成分逐只技术面 + 规则引擎预筛（供 LLM 精挑）
                names = query.get("names", [""])
                ns = [fix_cjk(n) for n in names[0].split(",") if n.strip()]
                if query.get("async") == ["1"]:
                    from analysis_jobs import JOBS

                    job_id = JOBS.submit(
                        self.user["id"],
                        lambda: gud.analyze_pool(ns, force=force),
                        self._analysis_quota,
                        self._quota_run,
                    )
                    self._quota_run = (
                        None  # The job owns the reservation until completion.
                    )
                    self._json({"job_id": job_id, "status": "running"}, 202)
                    return
                out = cached(
                    "pa_" + "|".join(ns),
                    lambda: gud.analyze_pool(ns, force=force),
                    force,
                )
            elif path.startswith("/api/gap-up/analysis-jobs/"):
                from analysis_jobs import JOBS

                out = JOBS.read(self.user["id"], path.rsplit("/", 1)[-1])
                if out is None:
                    self._json({"error": "分析任务不存在或已过期，请重新运行"}, 404)
                    return
            elif path == "/api/gap-up/review-analyze":
                # 自动复盘：对推荐记录里的股票拉实时行情+技术面+规则引擎评分（供 LLM 找差异原因）
                codes = query.get("codes", [""])
                cs = [fix_cjk(c) for c in codes[0].split(",") if c.strip()]
                out = cached(
                    "ra_" + "|".join(sorted(cs)),
                    lambda: gud.review_analyze(cs, force=force),
                    force,
                )
            elif path == "/api/gap-up/premarket":
                # 开盘前分析：昨日A股收盘快照 + 隔夜美股/中概 + 隔夜消息 + 隔夜公告 + 港股收盘
                out = cached(
                    "premarket", lambda: gud.fetch_premarket_all(force=force), force
                )
            elif path == "/api/gap-up/premarket/intel":
                # 利好利空全景分析：多源消息池（东财7x24+新浪7x24+新浪滚动+公告+美股映射+昨日盘面）
                out = cached(
                    "premarket_intel",
                    lambda: gud.fetch_premarket_intel(force=force),
                    force,
                )
            elif path == "/api/gap-up/overnight-risk":
                out = cached(
                    "overnight_risk",
                    lambda: gud.fetch_premarket_intel(force=force, news_only=True),
                    force,
                )
            elif path == "/api/gap-up/news-search":
                # 消息面搜索：按关键词过滤东财7x24实时快讯（输入 keyword，实时抓取）
                kw = fix_cjk(query.get("keyword", [""])[0] or "").strip()
                lim = int(query.get("limit", ["40"])[0] or "40")
                if not kw:
                    self._json(
                        {
                            "error": "缺少 keyword 参数",
                            "example": "/api/gap-up/news-search?keyword=机器人&fresh=1",
                        },
                        400,
                    )
                    return
                out = cached(
                    "ns_" + kw,
                    lambda: gud.fetch_news_search(
                        kw, force=force, limit=min(max(lim, 5), 80)
                    ),
                    force,
                )
            elif path == "/api/gap-up/search-stock":
                # 2026-08-24 个股预测：名称/代码→股票解析（腾讯 smartbox，支持代码/名称/拼音）
                kw = fix_cjk(query.get("keyword", [""])[0] or "").strip()
                if not kw:
                    self._json(
                        {
                            "error": "缺少 keyword 参数",
                            "example": "/api/gap-up/search-stock?keyword=贵州茅台",
                        },
                        400,
                    )
                    return
                out = gud.search_stock(kw, force=force)
            elif path.startswith("/api/gap-up/single/"):
                # 2026-08-24 个股预测：多源聚合 + 完整性门禁（K线/分时/行情缺失自动换源补抓，仍不足则拒绝分析）
                code = path.rsplit("/", 1)[1]
                out = gud.fetch_single_stock(code, force=force)
            elif path == "/api/gap-up/premarket/us":
                out = cached(
                    "premarket_us",
                    lambda: {
                        "indexes": gud.fetch_us_indexes(force=force),
                        "watch": gud.fetch_us_watch(force=force),
                    },
                    force,
                )
            elif path == "/api/gap-up/premarket/ann":
                out = cached(
                    "premarket_ann",
                    lambda: gud.fetch_announcements(40, force=force),
                    force,
                )
            elif path == "/api/gap-up/premarket/news":
                out = cached(
                    "premarket_news",
                    lambda: gud.fetch_overnight_news(force=force, limit=80),
                    force,
                )
            elif path == "/api/gap-up/premarket/hk":
                out = cached(
                    "premarket_hk", lambda: gud.fetch_hk_close(force=force), force
                )
            elif path == "/api/gap-up/rules-config":
                out = gud.load_rules_config(force=True)
            elif path == "/api/gap-up/rules-config/reset":
                out = gud.reset_rules_config()
            elif path.startswith("/api/gap-up/sector-members/"):
                code = path.rsplit("/", 1)[1]
                out = cached(
                    "sm_" + code,
                    lambda: gud.fetch_sector_members(code, force=force),
                    force,
                )
            elif path.startswith("/api/gap-up/tech/"):
                code = path.rsplit("/", 1)[1]
                out = gud.fetch_kline_analysis(code, force=force)
            elif path.startswith("/api/gap-up/kline/"):
                code = path.rsplit("/", 1)[1]
                out = gud.fetch_kline_analysis(code)
            elif path.startswith("/api/gap-up/tail/"):
                code = path.rsplit("/", 1)[1]
                out = gud.fetch_tail(code)
            elif path.startswith("/api/gap-up/quote/"):
                code = path.rsplit("/", 1)[1]
                out = gud.fetch_quote(code) or {"error": "无此股票"}
            elif path == "/api/gap-up/window":
                # A02/A03（2026-10-07）：复盘窗口接口。语义变更：
                #   · date=推荐日（必传语义；缺省=今天）。返回【推荐日的下一个真实交易日】
                #     9:30-9:50 窗口表现，命中基准=推荐日最终收盘价。
                #   · 缺收盘/缺历史分钟/缺 9:50 点 → data_insufficient=true + reason，不补 0。
                #   · 周末/节假日自动顺延（交易日历来自真实日K）。
                #   · 服务层缓存键 = win:{code}:{rec_date}（代码+日期，fetch_window_for_recommendation 内部实现）。
                #   · 兼容：不带 date 仍可用（走 fetch_minute_window 当日口径），复盘页必须带 date。
                code = fix_cjk(query.get("code", [""])[0] or "").strip()
                if not code:
                    self._json(
                        {
                            "error": "缺少 code 参数",
                            "example": "/api/gap-up/window?code=600519&date=2026-08-21",
                        },
                        400,
                    )
                    return
                date = (query.get("date", [""])[0] or "").strip() or None
                if date:
                    out = gud.fetch_window_for_recommendation(code, date, force=force)
                else:
                    out = gud.fetch_minute_window(code, date=None, force=force)
            elif path == "/api/gap-up/quotes":
                # 2026-09-09 持仓监控：批量实时行情查询（逗号分隔代码）
                codes_raw = fix_cjk(query.get("codes", [""])[0] or "").strip()
                if not codes_raw:
                    self._json(
                        {
                            "error": "缺少 codes 参数",
                            "example": "/api/gap-up/quotes?codes=600519,000001",
                        },
                        400,
                    )
                    return
                codes = [c.strip() for c in codes_raw.split(",") if c.strip()]
                results = []
                for c in codes[:20]:  # 最多 20 只
                    q = gud.fetch_quote(c, force=force)
                    if q:
                        results.append(q)
                out = {"quotes": results, "count": len(results)}
            elif path.startswith("/api/gap-up/intraday/"):
                # 2026-09-10 持仓监控：个股当日分时数据（供前端迷你分时图）
                code = path.rsplit("/", 1)[1]
                out = gud.fetch_intraday(code, force=force)
            elif path == "/health":
                out = {"ok": True, "time": time.strftime("%H:%M:%S")}
            else:
                self._json(
                    {
                        "error": f"未知路径 {path}",
                        "routes": [
                            "/api/gap-up/all",
                            "/api/gap-up/market-temp",
                            "/api/gap-up/sector-flow",
                            "/api/gap-up/news",
                            "/api/gap-up/sector-dict",
                            "/api/gap-up/pool-analyze?names=",
                            "/api/gap-up/window?code=&date=",
                            "/api/gap-up/kline/<code>",
                            "/api/gap-up/tail/<code>",
                            "/api/gap-up/quote/<code>",
                            "/api/gap-up/single/<code>",
                            "/api/gap-up/intraday/<code>",
                            "/api/gap-up/search-stock?keyword=",
                        ],
                    },
                    404,
                )
                return
            self._json(out)
        except Exception as e:
            self._json({"error": f"服务异常: {e}"}, 500)


install_security(Handler)

# 周六自动周度分析（2026-08-24 用户重构要求）：每周六 08:00 自动跑一次周度数据抓取+统计，
# 结果写入文件（data/weekly_report.json），前端可读；不依赖用户手动点击。
# 线程常驻：每 30 秒检查一次是否到周六 08:00-08:05 窗口且本周未跑过。
_DATA_DIR = Path(__file__).resolve().parent.parent / "data"
WEEKLY_REPORT_FILE = _DATA_DIR / "weekly_report.json"
WEEKLY_MARK_FILE = _DATA_DIR / ".weekly_mark"
_weekly_lock = threading.Lock()


def _run_weekly_if_due():
    try:
        now = time.localtime()
        # 周六(5) 且 08:00-08:05 窗口
        if now.tm_wday != 5 or now.tm_hour != 8 or now.tm_min > 5:
            return
        with _weekly_lock:
            # 幂等：当天已跑过则跳过
            try:
                if (
                    WEEKLY_MARK_FILE.exists()
                    and WEEKLY_MARK_FILE.read_text().strip()
                    == time.strftime("%Y-%m-%d")
                ):
                    return
            except Exception:
                pass
            print("[weekly] 周六自动周度分析启动…", flush=True)
            try:
                out = gud.fetch_week_analyze(force=True)
                WEEKLY_MARK_FILE.write_text(time.strftime("%Y-%m-%d"))
                WEEKLY_REPORT_FILE.parent.mkdir(parents=True, exist_ok=True)
                WEEKLY_REPORT_FILE.write_text(
                    json.dumps(out, ensure_ascii=False, indent=1), encoding="utf-8"
                )
                print(
                    f"[weekly] 周度分析完成：{out.get('candidate_count')} 只候选，用时 {out.get('elapsed_ms')}ms",
                    flush=True,
                )
            except Exception as e:
                print(f"[weekly] 周度分析失败: {e}", flush=True)
    except Exception as e:
        print(f"[weekly] 定时检查异常: {e}", flush=True)


def _weekly_thread():
    while True:
        time.sleep(30)
        _run_weekly_if_due()


def main():
    import signal

    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8766
    srv = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    print(f"gap-up-data 服务启动: http://127.0.0.1:{port}/api/gap-up/all", flush=True)
    from probe_sources import start_health_monitor

    start_health_monitor()
    from historical_data import start_monitor

    start_monitor()
    # 周六自动周度分析后台线程
    threading.Thread(target=_weekly_thread, daemon=True).start()
    print("周六自动周度分析定时器已启动（每周六 08:00）", flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        from tdx_provider import TDX

        TDX.worker.shutdown()
        srv.server_close()


if __name__ == "__main__":
    main()
