#!/usr/bin/env python3
"""生成 ba-http「Blade Agent · 接口耗时」面板 JSON。

为什么用脚本而不是直接提交 Grafana 导出的 JSON：导出的文件里带着 id、version、
meta 这些部署现场的东西，改一个面板会整份重排，review 时看不出真正改了什么。
这里只声明面板本身，输出是稳定、可 diff 的。

用法：

    uv run python docs/observability/dashboards/build_ba_http.py            # 覆盖写同目录 json
    uv run python docs/observability/dashboards/build_ba_http.py --print     # 打到 stdout

导入到 Grafana（会覆盖同 uid 的面板）：

    curl -s -u "$USER:$PASS" -H 'Content-Type: application/json' \\
      -X POST "$GRAFANA/api/dashboards/db" \\
      -d "{\\"dashboard\\": $(cat ba-http.json), \\"overwrite\\": true, \\"message\\": \\"import\\"}"
"""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any

DS = {"type": "prometheus", "uid": "prometheus"}
# 与现有面板一致：求和速率窗口取 5m，不要引入第二个窗口让两条线口径不同。
WINDOW = "5m"


def _target(expr: str, legend: str, ref_id: str) -> dict[str, Any]:
    return {
        "datasource": DS,
        "expr": expr,
        "legendFormat": legend,
        "refId": ref_id,
    }


def row(panel_id: int, title: str, y: int) -> dict[str, Any]:
    return {
        "id": panel_id,
        "type": "row",
        "title": title,
        "collapsed": False,
        "gridPos": {"h": 1, "w": 24, "x": 0, "y": y},
        "panels": [],
    }


def timeseries(
    panel_id: int,
    title: str,
    targets: list[dict[str, Any]],
    *,
    y: int,
    x: int = 0,
    w: int = 12,
    h: int = 9,
    unit: str = "s",
    description: str = "",
) -> dict[str, Any]:
    return {
        "id": panel_id,
        "type": "timeseries",
        "title": title,
        "description": description,
        "datasource": DS,
        "gridPos": {"h": h, "w": w, "x": x, "y": y},
        "targets": targets,
        "fieldConfig": {
            "defaults": {
                "unit": unit,
                "custom": {"drawStyle": "line", "fillOpacity": 8, "lineWidth": 1},
            },
            "overrides": [],
        },
        "options": {
            "legend": {"calcs": [], "displayMode": "table", "placement": "bottom"},
            "tooltip": {"mode": "multi", "sort": "desc"},
        },
    }


def stat(
    panel_id: int,
    title: str,
    expr: str,
    *,
    y: int,
    x: int,
    unit: str = "s",
    description: str = "",
) -> dict[str, Any]:
    return {
        "id": panel_id,
        "type": "stat",
        "title": title,
        "description": description,
        "datasource": DS,
        "gridPos": {"h": 4, "w": 6, "x": x, "y": y},
        "targets": [_target(expr, title, "A")],
        "fieldConfig": {
            "defaults": {
                "unit": unit,
                "custom": {"fillOpacity": 10},
            },
            "overrides": [],
        },
        "options": {
            "reduceOptions": {"calcs": ["lastNotNull"], "fields": "", "values": False},
            "colorMode": "value",
            "graphMode": "area",
        },
    }


# ---- 表达式 ----------------------------------------------------------------

GO = "blade_agent_go_http_request_duration_seconds"
PY = "blade_agent_http_request_duration_seconds"
EP = "blade_agent_http_endpoint_duration_seconds"

# 逐接口面板只看真正的接口：``unrouted:`` 前缀的是没有路由模板的请求（准入拒绝、
# 未匹配路径）。长连接（Socket.IO 轮询 / SSE）已在服务端不打点，所以面板侧不用管。
EP_REAL = 'endpoint!~"^unrouted:"'

# 两层对比只能用两边取值相同的 route 族。Go 的 RouteLabel
# （ba/internal/metrics/middleware.go）和 Python 的 request_route_family
# （server/src/blade_agent/server/http_admission.py）是各自独立的分类器，只在这
# 些族上取值一致；其余请求两边给出不同的名字，例如 /api/solutions/... 在 Go 侧是
# api-other、Python 侧是 other，/app-proxy/... 是 published-app-proxy 对 other。
# 不限定就会把 "api-other 网关" 和 "other Python" 这两条毫不相关的曲线并排画在
# 同一个面板里，看起来像对比、其实不是。
#
# 根治办法是让两个分类器共用同一张映射表，那是跨 Go/Python 的改动；在那之前面板
# 只展示对得上的族。改任一侧分类器时，这份名单要跟着更新。
_SHARED_ROUTE_FAMILIES = (
    "socketio",
    "sessions",
    "app-cli",
    "ls",
    "stop",
    "background-tasks",
    "workspace-transfer",
    "app-mirror-health",
    "browser-health",
    "observability",
    "search",
    "agent-board",
    "auth",
    "version",
    "chat-groups",
    "projects",
    "daemon",
    "scheduled-tasks",
)
SHARED_ROUTE = 'route=~"{}"'.format("|".join(_SHARED_ROUTE_FAMILIES))

# Go 网关的直方图按 handler 的完整生命周期记录，所以长连接的「耗时」是连接寿命。
# Go 直方图最高有限桶是 60s（ba/internal/metrics/metrics.go），超出的样本全落
# +Inf，histogram_quantile 会直接报 60s；混进分位数算出来的就不是接口延迟。
#
# 只排掉 socketio。它整族都是 HTTP 长轮询，没有别的东西走这个前缀，排掉是干净的。
#
# **不排 sandbox-port-proxy（/proxy/...）与 published-app-proxy（/app-proxy/...）**：
# 这两族同时承载普通 HTTP —— 用户应用的页面、静态资源、七种方法的普通请求，
# WebSocket 只是其中一部分（两者的 WS 是独立路由）。整族排掉会把真实的代理接口延迟
# 一起删掉，而 route 粒度上分不出哪次请求是升级。要正确处理需要 Go 侧在指标上区分
# upgrade 请求，属独立改动，由 #2893 跟踪。
#
# SSE 同理排不掉：它在 Go 侧归属各自的 API 族（agent-board、api-other …），
# route 粒度与普通 JSON 接口无法区分。
_LONG_LIVED_FAMILIES = ("socketio",)
GO_LATENCY_ONLY = 'route!~"{}"'.format("|".join(_LONG_LIVED_FAMILIES))


def q(
    metric: str, quantile: float, group: str | None = None, selector: str = ""
) -> str:
    """分位数查询。group=None 时聚合掉所有维度，得到全局分位。"""
    by = f"sum by (le, {group})" if group else "sum by (le)"
    sel = f"{{{selector}}}" if selector else ""
    return (
        f"histogram_quantile({quantile}, {by} (rate({metric}_bucket{sel}[{WINDOW}])))"
    )


def avg(metric: str, group: str, selector: str = "") -> str:
    """平均耗时 = rate(sum) / rate(count)。

    不能用 histogram 的 _sum / _count 直接除 _count 而不加 rate：_sum/_count
    是累计值，直接除得到的是「进程启动至今」的平均，曲线几乎不动，看不出此刻
    的变化。两边都要取 rate。
    """
    sel = f"{{{selector}}}" if selector else ""
    return (
        f"sum by ({group}) (rate({metric}_sum{sel}[{WINDOW}])) "
        f"/ clamp_min(sum by ({group}) (rate({metric}_count{sel}[{WINDOW}])), 0.001)"
    )


def build() -> dict[str, Any]:
    panels: list[dict[str, Any]] = []
    pid = 0

    def nid() -> int:
        nonlocal pid
        pid += 1
        return pid

    # 名字取自指标本身，避免到处手写字符串时拼错成不存在的指标（拼错了面板
    # 只会显示 No data，不会报错）。
    go_qps = "blade_agent_go_http_requests_total"

    # --- 概览 ---------------------------------------------------------------
    panels.append(row(nid(), "概览（Go 网关入口口径）", 0))
    _percentile_note = (
        "已排除 Socket.IO 轮询："
        "网关按 handler 完整生命周期记录，它们的时长是连接寿命不是接口延迟，"
        "而 Go 直方图最高有限桶只有 60s，混进来会让分位数直接顶在 60s。"
        "SSE 与 /proxy、/app-proxy 的 WebSocket 在 route 粒度上分不出来，仍包含在内（见 #2893）。"
        "下面「入口 QPS」「错误率」是全量口径，未做此排除。"
    )
    panels.append(
        stat(
            nid(),
            "接口 p95（不含 Socket.IO 轮询）",
            q(GO, 0.95, None, GO_LATENCY_ONLY),
            y=1,
            x=0,
            description=_percentile_note,
        )
    )
    panels.append(
        stat(
            nid(),
            "接口 p99（不含 Socket.IO 轮询）",
            q(GO, 0.99, None, GO_LATENCY_ONLY),
            y=1,
            x=6,
            description=_percentile_note,
        )
    )
    panels.append(
        stat(
            nid(),
            "入口 QPS",
            f"sum(rate({go_qps}[{WINDOW}]))",
            y=1,
            x=12,
            unit="reqps",
        )
    )
    panels.append(
        stat(
            nid(),
            "错误率",
            f'sum(rate({go_qps}{{status=~"5.."}}[{WINDOW}]))'
            f" / clamp_min(sum(rate({go_qps}[{WINDOW}])), 0.001)",
            y=1,
            x=18,
            unit="percentunit",
        )
    )

    # --- 按接口耗时（网关） -------------------------------------------------
    # avg 与 p95 并排，是这个面板存在的理由：avg 被快请求拉低、p95 看长尾，
    # 两者背离（avg 平稳但 p95 抬升）通常意味着少数用户在被拖慢。
    #
    # 这一节所有「耗时」口径都带 GO_LATENCY_ONLY。规则只有一条：**这个面板里任何
    # 读作延迟的数字都不含长连接**。按 route 分组时长连接虽然是独立曲线、不会污染
    # 别的族，但它贴在 60s 的样子和上面那句「少数用户被拖慢」的读法直接冲突，看板
    # 上没法要求每个人记住哪几条曲线要换一种读法。连接寿命本身有价值，所以单独给
    # 它一个面板，而不是丢掉。
    panels.append(row(nid(), "按接口耗时（Go 网关，不含 Socket.IO 轮询）", 5))
    panels.append(
        timeseries(
            nid(),
            "各接口平均耗时",
            [_target(avg(GO, "route", GO_LATENCY_ONLY), "{{route}}", "A")],
            y=6,
            x=0,
            description="平均耗时看整体水位，被快请求拉平，要和右侧 p95 一起读。"
            "已排除 Socket.IO 轮询，它在下面的「长连接寿命」面板里单独看。",
        )
    )
    panels.append(
        timeseries(
            nid(),
            "各接口 p95",
            [_target(q(GO, 0.95, "route", GO_LATENCY_ONLY), "{{route}}", "A")],
            y=6,
            x=12,
            description="p95 看长尾：avg 平稳而这里抬升，说明少数用户在被拖慢。"
            "已排除 Socket.IO 轮询——否则它会贴在直方图 60s 的最高有限桶上，"
            "让这句读法失效。",
        )
    )
    panels.append(
        timeseries(
            nid(),
            "各接口 p50 / p99",
            [
                _target(q(GO, 0.50, "route", GO_LATENCY_ONLY), "{{route}} p50", "A"),
                _target(q(GO, 0.99, "route", GO_LATENCY_ONLY), "{{route}} p99", "B"),
            ],
            y=15,
            x=0,
        )
    )
    panels.append(
        timeseries(
            nid(),
            "长连接寿命（Socket.IO 轮询）",
            [
                _target(
                    avg(GO, "route", f'route=~"{"|".join(_LONG_LIVED_FAMILIES)}"'),
                    "{{route}} 平均",
                    "A",
                ),
                _target(
                    q(GO, 0.95, "route", f'route=~"{"|".join(_LONG_LIVED_FAMILIES)}"'),
                    "{{route}} p95",
                    "B",
                ),
            ],
            y=24,
            x=12,
            description="上面各面板排除掉的 socketio 族在这里单独看。**这些数字是连接"
            "寿命，不是接口延迟**：Socket.IO 的 HTTP 轮询由服务端挂起到有数据可发"
            "（ping_interval 60s），网关按 handler 完整生命周期记录。曲线贴在 60s 是"
            "直方图最高有限桶的钳制效果，属预期，不代表接口变慢。用它看「谁占着连接」，"
            "不要用它判断接口性能。注意这里**不含** /proxy 与 /app-proxy 的 WebSocket："
            "那两族同时承载普通 HTTP，route 粒度上分不出升级请求，混进来会把普通代理"
            "请求也标成连接寿命（见 #2893）。",
        )
    )
    panels.append(
        timeseries(
            nid(),
            "各接口 QPS",
            [
                _target(
                    f"sum by (route) (rate({go_qps}[{WINDOW}]))",
                    "{{route}}",
                    "A",
                )
            ],
            y=15,
            x=12,
            unit="reqps",
        )
    )
    panels.append(
        timeseries(
            nid(),
            "各接口错误 QPS（5xx / 4xx）",
            [
                _target(
                    f'sum by (route) (rate({go_qps}{{status=~"5.."}}[{WINDOW}]))',
                    "{{route}} 5xx",
                    "A",
                ),
                _target(
                    f'sum by (route) (rate({go_qps}{{status=~"4.."}}[{WINDOW}]))',
                    "{{route}} 4xx",
                    "B",
                ),
            ],
            description="这里是每秒失败请求数（绝对量），不是失败占比——流量涨了曲线"
            "就会涨，哪怕失败比例没变。占比看概览的「错误率」，它是除过总量的；"
            "要判断某个族是否异常，把这条和左边「各接口 QPS」对着看。",
            y=24,
            x=0,
            unit="reqps",
        )
    )

    # --- 单接口耗时（Python 路由模板） --------------------------------------
    # 上面按 route 是 20 个粗分组，只回答「哪个区域慢」；这一段用路由模板，
    # 回答「哪个接口慢」。两者互补，不是重复。
    panels.append(row(nid(), "单接口耗时（Python 路由模板）", 33))
    panels.append(
        timeseries(
            nid(),
            "接口平均耗时",
            [_target(avg(EP, "endpoint", EP_REAL), "{{endpoint}}", "A")],
            y=34,
            x=0,
            description="endpoint 是路由模板（如 /api/sessions/{session_id}/messages），"
            "不是原始路径，所以基数有界。",
        )
    )
    panels.append(
        timeseries(
            nid(),
            "接口 p95",
            [_target(q(EP, 0.95, "endpoint", EP_REAL), "{{endpoint}}", "A")],
            y=34,
            x=12,
        )
    )
    panels.append(
        timeseries(
            nid(),
            "接口 QPS（不含流式接口）",
            [
                _target(
                    f"sum by (endpoint) (rate({EP}_count{{{EP_REAL}}}[{WINDOW}]))",
                    "{{endpoint}}",
                    "A",
                )
            ],
            y=43,
            x=0,
            unit="reqps",
            description="请求量来自逐接口直方图的 _count，所以口径跟着它走："
            "成功的流式响应（SSE）不进这个指标，因此 env 检查、solution-layout "
            "build-stream 这类接口不会出现在这里。要看它们的请求量，用 route 族的 "
            "blade_agent_http_requests_total，它记录全部请求。"
            "流式接口的错误响应通常是 JSON、不是 text/event-stream，仍会计入。",
        )
    )
    panels.append(
        timeseries(
            nid(),
            "非 200 接口平均耗时",
            [
                _target(
                    avg(EP, "endpoint,status", 'status!="200",' + EP_REAL),
                    "{{endpoint}} {{status}}",
                    "A",
                )
            ],
            y=43,
            x=12,
            description="只统计非 200：慢的 401/404 和慢的 200 是两回事，"
            "混在一起看会把正常的接口水位拉偏。",
        )
    )
    panels.append(
        timeseries(
            nid(),
            "非 200 接口 QPS",
            [
                _target(
                    f'sum by (endpoint, status) (rate({EP}_count{{status!="200",{EP_REAL}}}[{WINDOW}]))',
                    "{{endpoint}} {{status}}",
                    "A",
                )
            ],
            y=52,
            x=0,
            unit="reqps",
            description="口径同「接口 QPS」：来自逐接口直方图的 _count。流式接口的"
            "失败响应一般是 JSON，会正常计入；只有真正以 text/event-stream 返回的"
            "成功流式响应不在这里。",
        )
    )

    # --- 网关 vs Python ------------------------------------------------------
    # 这两个面板有两层各自独立的口径差异，都不能忽略：
    #
    # 1) 标签口径：两边是独立的分类器，只在 _SHARED_ROUTE_FAMILIES 上取值相同，
    #    所以查询必须用 SHARED_ROUTE 限定，否则画出来的是两条同一面板里互不相干
    #    的曲线。
    # 2) 请求总体：即使族名对上了，Go 侧仍覆盖该族的全部网关请求（含它自己答的
    #    static/health 与 404），Python 侧只覆盖转发给 uvicorn 的那部分。两边的
    #    平均值属于不同的请求总体，相减得到的是流量构成差异、不是跳数开销，甚至
    #    会得到负数（实测 sessions 族出现过 -2978ms）。
    #
    # 所以这里只并排展示绝对值、各自看趋势；既不相减，也不从两条线的相对高低反推
    # 时间花在哪一层。真的要拆出跳数开销，需要让 Go 只统计转发给 Python 的请求，
    # 那是另一件事。
    panels.append(row(nid(), "网关 vs Python（定位慢在哪一层）", 61))
    panels.append(
        timeseries(
            nid(),
            "同一接口两层平均耗时对比",
            [
                _target(avg(GO, "route", SHARED_ROUTE), "{{route}} 网关", "A"),
                _target(avg(PY, "route", SHARED_ROUTE), "{{route}} Python", "B"),
            ],
            y=62,
            x=0,
            description="两层各自的平均耗时趋势，只展示两边 route 取值一致的族。"
            "两条线不能相减，也不能从相对高低判断时间花在哪一层：网关侧包含它本地"
            "答的请求，Python 侧只包含被转发来的，同一族里两者是不同的请求总体。"
            "只能各自看各自的趋势和突变。",
        )
    )
    panels.append(
        timeseries(
            nid(),
            "两层请求量对比（判断口径差异）",
            [
                _target(
                    f"sum by (route) (rate({go_qps}{{{SHARED_ROUTE}}}[{WINDOW}]))",
                    "{{route}} 网关",
                    "A",
                ),
                _target(
                    f"sum by (route) (rate(blade_agent_http_requests_total{{{SHARED_ROUTE}}}[{WINDOW}]))",
                    "{{route}} Python",
                    "B",
                ),
            ],
            y=62,
            x=12,
            unit="reqps",
            description="看某族在两层各有多少请求（同样只含两边 route 一致的族）。"
            "网关量明显大于 Python 量，说明该族有相当部分由网关本地回答，"
            "此时两层的平均耗时属于不同请求总体，差值不能当作跳数开销"
            "（实测 sessions 族的差值会是负数）。",
        )
    )

    # --- 并发与准入 ----------------------------------------------------------
    panels.append(row(nid(), "并发与准入", 71))
    panels.append(
        timeseries(
            nid(),
            "在途请求数",
            [
                _target(
                    "blade_agent_go_http_in_flight_requests", "网关 {{instance}}", "A"
                ),
                # Python 侧按 worker（instance）拆开，不求和：每个 uvicorn 是独立
                # 进程、独立 registry，Prometheus 抓取时自动附带 instance 标签。
                # 求和后只能看到全局在途数，看不出「哪个 worker 单独堆了请求」——
                # 而这正是排查 event loop 被占死时的第一个问题。
                #
                # 注意这个值量的是「已被接受、正在占用协程」的请求，不是 uvicorn
                # accept 队列里的排队数（ASGI 层拿不到队列深度）。判读要和同一
                # 看板的 event loop lag 一起看：在途高 + lag 高是 event loop 被
                # 同步代码卡住，在途高 + lag 低则是下游（DB / LLM / 沙盒）慢。
                _target(
                    "blade_agent_http_in_flight_requests", "Python {{instance}}", "B"
                ),
            ],
            y=72,
            x=0,
            unit="short",
            description="网关侧按 instance 拆；Python 侧同样按 instance 拆（每个 uvicorn"
            " 独立进程）。这是「正在被处理」的请求数，不是 uvicorn 排队深度：ASGI"
            " 层拿不到 accept 队列长度。要和 event loop lag 一起判读——在途高"
            " + lag 高＝event loop 被同步代码卡住；在途高 + lag 低＝下游慢。",
        )
    )
    panels.append(
        timeseries(
            nid(),
            "准入拒绝速率",
            [
                _target(
                    "sum by (group, kind) (rate(blade_agent_go_http_admission_rejected_total[5m]))",
                    "网关 {{group}}/{{kind}}",
                    "A",
                ),
                _target(
                    "sum by (group, kind) (rate(blade_agent_http_admission_rejected_total[5m]))",
                    "Python {{group}}/{{kind}}",
                    "B",
                ),
            ],
            y=72,
            x=12,
            unit="reqps",
        )
    )

    return {
        "uid": "ba-http",
        "title": "Blade Agent · 接口耗时",
        "tags": ["blade-agent"],
        "timezone": "browser",
        "time": {"from": "now-3h", "to": "now"},
        "refresh": "10s",
        "schemaVersion": 39,
        "panels": panels,
    }


def main() -> None:
    dash = build()
    if "--print" in sys.argv:
        print(json.dumps(dash, indent=2, ensure_ascii=False))
        return
    out = Path(__file__).with_name("ba-http.json")
    out.write_text(
        json.dumps(dash, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
    )
    print(f"wrote {out} ({len(dash['panels'])} panels)")


if __name__ == "__main__":
    main()
