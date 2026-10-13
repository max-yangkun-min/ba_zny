#!/usr/bin/env python3
"""
次日高开推荐系统 —— 业务 CLI（命令名 gap-up-data）

智能体在沙盒 Bash 中直接调用（不是 blade gap-up-data），例如：
    gap-up-data --help
    gap-up-data market-temp --json
    gap-up-data quote 600519
    gap-up-data rules-config

数据来源：应用自带的实时数据服务 /api/gap-up/*（CLI 在智能体沙盒内运行，
因此默认指向应用对外地址；可用 GAPUP_DATA_BASE 或 GAPUP_BASE 覆盖）。
身份：会话环境变量 GAPUP_APP_TOKEN 携带当前登录用户的 应用会话 token；
所有请求以该用户身份调用，隔日上涨推荐的每日额度由服务端强制核销，
无法通过本 CLI 绕过。缺 token 时网关直接 401，不提供匿名降级。
输出统一为 JSON。
"""

import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request

DEFAULT_BASE = ""
TOKEN_KEYS = ("GAPUP_APP_TOKEN",)


def auth_token() -> str:
    """当前登录用户的 应用会话 token；智能体不得引导用户手工提供或猜测。"""
    for key in TOKEN_KEYS:
        value = (os.environ.get(key) or "").strip()
        if value:
            return value
    return ""


COMMANDS = {
    "all": {
        "path": "/api/gap-up/all",
        "help": "一次拉全：大盘情绪 + 涨停池 + 板块资金 + 涨幅榜 + 快讯（时间紧时首选）",
        "args": [],
    },
    "market-temp": {
        "path": "/api/gap-up/market-temp",
        "help": "大盘情绪与趋势：涨停家数、炸板率、连板高度、指数趋势与均线",
        "args": [],
    },
    "quota": {
        "path": "/api/gap-up/quota",
        "help": "当前登录用户今日隔日上涨推荐额度（剩余/上限，北京时间每日重置）",
        "args": [],
    },
    "sector-flow": {
        "path": "/api/gap-up/sector-flow",
        "help": "行业/概念板块资金流（按主力净流入排序）",
        "args": [],
    },
    "gainers": {
        "path": "/api/gap-up/gainers",
        "help": "今日涨幅榜（前 60 只）",
        "args": [],
    },
    "limitup": {
        "path": "/api/gap-up/all",
        "help": "当日涨停池（从 all 中取 market.pool，含涨停时间/封单/开板次数）",
        "args": [],
        "extract": "market.pool",
    },
    "news": {
        "path": "/api/gap-up/news",
        "help": "实时快讯（东财 7x24，近 25 条）",
        "args": [],
    },
    "news-search": {
        "path": "/api/gap-up/news-search",
        "help": "按关键词搜索实时快讯",
        "args": ["keyword"],
    },
    "sector-list": {
        "path": "/api/gap-up/sector-list",
        "help": "全部可交易板块列表（行业 + 概念），供选股前挑板块",
        "args": [],
    },
    "sector-members": {
        "path": "/api/gap-up/sector-members-by-name",
        "help": "按板块名取成分股（多个板块用英文逗号分隔）",
        "args": ["names"],
    },
    "pool-analyze": {
        "path": "/api/gap-up/pool-analyze",
        "help": "对选中板块全成分逐只做技术面 + 规则引擎六维预筛（选股主入口）",
        "args": ["names"],
        "timeout": 200,
    },
    "quote": {
        "path": "/api/gap-up/quote/{code}",
        "help": "个股实时行情",
        "args": ["code"],
    },
    "quotes": {
        "path": "/api/gap-up/quotes",
        "help": "批量实时行情（最多 20 只，英文逗号分隔）",
        "args": ["codes"],
    },
    "kline": {
        "path": "/api/gap-up/kline/{code}",
        "help": "个股日K与均线分析",
        "args": ["code"],
    },
    "tail": {
        "path": "/api/gap-up/tail/{code}",
        "help": "个股尾盘分时",
        "args": ["code"],
    },
    "intraday": {
        "path": "/api/gap-up/intraday/{code}",
        "help": "个股当日分时数据",
        "args": ["code"],
    },
    "single": {
        "path": "/api/gap-up/single/{code}",
        "help": "个股多源聚合分析（含完整性门禁，数据不足会拒绝分析）",
        "args": ["code"],
    },
    "search-stock": {
        "path": "/api/gap-up/search-stock",
        "help": "股票解析：名称/代码/拼音 → 股票代码",
        "args": ["keyword"],
    },
    "window": {
        "path": "/api/gap-up/window",
        "help": "次日 9:30-9:50 分钟窗口走势（复盘命中判定用，可带 date=YYYY-MM-DD 回溯）",
        "args": ["code"],
        "optional": ["date"],
    },
    "premarket": {
        "path": "/api/gap-up/premarket",
        "help": "开盘前全景：昨日收盘快照 + 隔夜美股/中概 + 隔夜消息 + 公告 + 港股",
        "args": [],
        "timeout": 120,
    },
    "premarket-intel": {
        "path": "/api/gap-up/premarket/intel",
        "help": "利好利空全景：多源消息池逐条判定利好/利空",
        "args": [],
        "timeout": 120,
    },
    "review-analyze": {
        "path": "/api/gap-up/review-analyze",
        "help": "自动复盘：对指定股票拉实时行情 + 技术面 + 规则评分（找推荐偏差原因）",
        "args": ["codes"],
        "timeout": 120,
    },
    "rules-config": {
        "path": "/api/gap-up/rules-config",
        "help": "查看当前生效的规则引擎配置（选股阈值/概率校准/三层过滤参数）",
        "args": [],
    },
    "weekly-analyze": {
        "path": "/api/gap-up/weekly-analyze",
        "help": "周度统计：各维度信号胜率 + 候选池画像",
        "args": [],
        "timeout": 200,
    },
}

BASE_KEYS = ("GAPUP_DATA_BASE", "GAPUP_BASE", "VITE_MARKET_BASE")


def base_url() -> str:
    for key in BASE_KEYS:
        value = (os.environ.get(key) or "").strip()
        if value:
            return value.rstrip("/")
    return DEFAULT_BASE


def usage(stream=sys.stdout) -> None:
    print("gap-up-data —— 次日高开推荐系统实时数据 CLI", file=stream)
    print("\n用法：gap-up-data <命令> [参数...] [--raw]", file=stream)
    print("\n命令：", file=stream)
    width = max(len(name) for name in COMMANDS)
    for name, spec in COMMANDS.items():
        args = " ".join(f"<{a}>" for a in spec["args"])
        opt = " ".join(f"[{a}=...]" for a in spec.get("optional", []))
        print(f"  {name.ljust(width)} {spec['help']}", file=stream)
        if args or opt:
            print(f"  {' ' * width} 参数：{args} {opt}".rstrip(), file=stream)
    print("\n通用选项：", file=stream)
    print("  --json        以 JSON 输出（默认行为，保留兼容）", file=stream)
    print("  --raw         输出服务端原始 JSON（不截断）", file=stream)
    print("  --fresh       绕过服务端缓存，强制重新抓取", file=stream)
    print("  --limit N     截断结果条目数（行情列表类命令，默认 30）", file=stream)
    print("\n示例：", file=stream)
    print("  gap-up-data market-temp", file=stream)
    print("  gap-up-data sector-members 半导体", file=stream)
    print("  gap-up-data pool-analyze 半导体,创新药", file=stream)
    print("  gap-up-data quote 600519", file=stream)
    print("  gap-up-data window 600519 date=2026-09-17", file=stream)
    print(
        "\n注意：沙盒直连应用时，如默认地址不可达，请设置环境变量 GAPUP_DATA_BASE。",
        file=stream,
    )


def fetch(path: str, timeout: int) -> tuple[int, object]:
    url = f"{base_url()}{path}"
    headers = {"Accept": "application/json"}
    token = auth_token()
    if token:
        # 双头：Authorization 为主，X-Gapup-Auth 为备用（平台域名网关可能改写 Authorization）
        headers["Authorization"] = token
        headers["X-Gapup-Auth"] = token
    req = urllib.request.Request(url, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            body = resp.read().decode("utf-8", "replace")
            try:
                return resp.status, json.loads(body)
            except json.JSONDecodeError:
                return resp.status, body
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", "replace")[:500]
        try:
            detail = json.loads(detail)
        except Exception:
            pass
        if exc.code == 401:
            return exc.code, {
                "error": "HTTP 401：未携带有效登录身份（GAPUP_APP_TOKEN 缺失或已过期）",
                "hint": "本命令以当前应用登录用户的身份调用；请让用户在应用内重新登录后再试。",
            }
        if exc.code == 429:
            return exc.code, {
                "error": "HTTP 429：今日推荐次数已用完或正在执行",
                "hint": "额度按北京时间每日重置；可建议用户明天再试或联系管理员调整额度。",
            }
        return exc.code, {"error": f"HTTP {exc.code}", "detail": detail}
    except Exception as exc:  # 连接失败/超时
        return 0, {
            "error": "无法连接数据服务",
            "detail": str(exc),
            "hint": f"当前地址 {base_url()}；可用环境变量 GAPUP_DATA_BASE 指定，例如 {DEFAULT_BASE}",
        }


def extract(data: object, dotted: str) -> object:
    cur = data
    for part in dotted.split("."):
        if isinstance(cur, dict) and part in cur:
            cur = cur[part]
        else:
            return data
    return cur


def truncate(data: object, limit: int) -> object:
    if isinstance(data, list) and limit > 0 and len(data) > limit:
        return {"total": len(data), "items": data[:limit], "truncated": True}
    if isinstance(data, dict):
        return {
            k: (
                v
                if not isinstance(v, list) or limit <= 0 or len(v) <= limit
                else v[:limit]
            )
            for k, v in data.items()
        }
    return data


def main(argv: list[str]) -> int:
    args = list(argv)
    if not args or args[0] in ("-h", "--help", "help"):
        usage()
        return 0
    if args[0] in ("--list", "list"):
        for name, spec in COMMANDS.items():
            print(f"{name}\t{spec['help']}")
        return 0

    name = args.pop(0)
    spec = COMMANDS.get(name)
    if spec is None:
        print(f"未知命令：{name}", file=sys.stderr)
        usage(sys.stderr)
        return 2

    positional: list[str] = []
    options: dict[str, str] = {}
    flags: set[str] = set()
    for item in args:
        if item.startswith("--"):
            key = item[2:]
            if "=" in key:
                k, v = key.split("=", 1)
                options[k] = v
            else:
                flags.add(key)
        elif "=" in item:
            k, v = item.split("=", 1)
            options[k] = v
        else:
            positional.append(item)

    required = spec["args"]
    if len(positional) < len(required):
        missing = required[len(positional) :]
        print(f"缺少参数：{' '.join(missing)}", file=sys.stderr)
        print(
            f"用法：gap-up-data {name} {' '.join('<%s>' % a for a in required)}",
            file=sys.stderr,
        )
        return 2

    path = spec["path"]
    query: dict[str, str] = {}
    for index, arg in enumerate(required):
        value = positional[index]
        if "{" + arg + "}" in path:
            path = path.replace("{" + arg + "}", urllib.parse.quote(value))
        else:
            query[arg] = value
    for key in spec.get("optional", []):
        if key in options:
            query[key] = options[key]
    if "fresh" in flags:
        query["fresh"] = "1"
    if query:
        path = f"{path}?{urllib.parse.urlencode(query)}"

    status, data = fetch(path, int(options.get("timeout", spec.get("timeout", 60))))
    if isinstance(data, dict) and spec.get("extract") and "error" not in data:
        data = extract(data, spec["extract"])

    if "raw" not in flags and isinstance(data, dict):
        limit = int(options.get("limit", 30))
        for key in (
            "pool",
            "gainers",
            "news",
            "sector_flow",
            "picks",
            "candidates",
            "items",
        ):
            if isinstance(data.get(key), list) and len(data[key]) > limit:
                data[key] = data[key][:limit]
                data[f"{key}_truncated_to"] = limit

    json.dump(data, sys.stdout, ensure_ascii=False, indent=1)
    sys.stdout.write("\n")
    return 0 if status and status < 400 else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
