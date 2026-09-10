"""压测私有鉴权桥 /api/internal/whoami。

whoami 被 nginx 用 `location ^~ /api/internal/ { return 404; }` 挡在外面，
必须直接打 Python 监听口（容器内默认 18020，本地 start_server.sh 也是 18020）。

它是全站鉴权的公共瓶颈，链路上串着三道互不共享的闸：

  AuthBridgeAdmission   20 个在途 whoami        → 429 authentication service is busy
  verify_and_provision  20 个**不同 token**     → 429 authentication refresh is busy
  provision 全局锁      串行落库，0.5s 预算      → 503 user database is busy

前两道的区别只能从 detail 看出来，所以本脚本按 detail 分类统计，而不是只看状态码。

三种模式：

  steady   固定并发压一段时间，看稳态吞吐和各闸的拒绝占比
  ramp     并发逐级加压，找拐点（第一次出现 429 的并发数）
  storm    复现"最后一个等待者断连 → 重试撞 cancelling 窗口"那条 429：
           同一 token 并发一批 → 在客户端预算处集体中断 → 立刻重试

关键参数是 --tokens：verify 槽按 token 去重，同一 token 的并发只占一个槽。
想压满那 20 个槽必须给 20 个以上**不同**的真实凭据，用一个 token 打再高并发
也只会卡在 provision 那把全局锁上，看不到 refresh busy。

示例：

  # 本地稳态压测，模拟 Go 网关的 2 秒预算
  uv run python scripts/pressure_whoami.py steady \\
      --token sk-blade-v3-xxxx --concurrency 32 --duration 20

  # 多凭据找拐点
  uv run python scripts/pressure_whoami.py ramp \\
      --tokens-file /tmp/pats.txt --max-concurrency 64 --step 8

  # 复现 refresh busy
  uv run python scripts/pressure_whoami.py storm \\
      --token sk-blade-v3-xxxx --burst 16 --rounds 20

  # cookie 登录态
  uv run python scripts/pressure_whoami.py steady \\
      --cookie 'blade_session=eyJ...' --concurrency 16 --duration 10
"""

from __future__ import annotations

import argparse
import asyncio
import json
import statistics
import sys
import time
from collections import Counter
from dataclasses import dataclass, field
from pathlib import Path

import httpx

WHOAMI_PATH = "/api/internal/whoami"

# 按 detail 归类，而不是状态码——三道闸都返回 429，只有 detail 能区分是哪一道。
LIMITER_BY_DETAIL = {
    "authentication service is busy; retry later": "bridge-admission (20 在途 whoami)",
    "authentication refresh is busy; retry later": "verify-slots (20 个不同 token)",
    "request capacity is busy; retry later": "http-admission (业务池/每用户配额)",
    "user database is busy": "provision-lock (0.5s 落库预算)",
    "Authentication service unavailable": "upstream (blade-oauth 429/503/超时)",
}


@dataclass
class Sample:
    elapsed: float
    status: int
    label: str


@dataclass
class Report:
    samples: list[Sample] = field(default_factory=list)
    wall: float = 0.0

    def add(self, elapsed: float, status: int, label: str) -> None:
        self.samples.append(Sample(elapsed, status, label))

    @property
    def ok(self) -> int:
        return sum(1 for s in self.samples if s.status == 200)

    def percentile(self, pct: float) -> float:
        values = sorted(s.elapsed for s in self.samples)
        if not values:
            return 0.0
        index = min(len(values) - 1, int(len(values) * pct / 100))
        return values[index]

    def render(self, title: str) -> None:
        total = len(self.samples)
        if not total:
            print(f"\n{title}: 没有采到任何样本")
            return
        rps = total / self.wall if self.wall > 0 else 0.0
        print(f"\n=== {title} ===")
        print(
            f"请求 {total}  成功 {self.ok} ({self.ok / total:.1%})  "
            f"耗时 {self.wall:.2f}s  吞吐 {rps:.1f} req/s"
        )
        print(
            "延迟 ms  p50={:.0f}  p90={:.0f}  p95={:.0f}  p99={:.0f}  max={:.0f}  mean={:.0f}".format(
                self.percentile(50) * 1000,
                self.percentile(90) * 1000,
                self.percentile(95) * 1000,
                self.percentile(99) * 1000,
                max(s.elapsed for s in self.samples) * 1000,
                statistics.fmean(s.elapsed for s in self.samples) * 1000,
            )
        )
        buckets = Counter(s.label for s in self.samples)
        print("结果分布：")
        for label, count in buckets.most_common():
            print(f"  {count:6d}  {count / total:6.1%}  {label}")


def classify(status: int, body: bytes) -> str:
    if status == 200:
        return "200 ok"
    detail = ""
    try:
        payload = json.loads(body)
        if isinstance(payload, dict):
            detail = str(payload.get("detail") or payload.get("error") or "")
    except (ValueError, TypeError):
        detail = body[:80].decode("utf-8", "replace")
    limiter = LIMITER_BY_DETAIL.get(detail)
    if limiter:
        return f"{status} {limiter}"
    return f"{status} {detail or '(no detail)'}"


def build_headers(token: str | None, cookie: str | None) -> dict[str, str]:
    headers: dict[str, str] = {}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    if cookie:
        headers["Cookie"] = cookie
    return headers


async def one_call(
    client: httpx.AsyncClient,
    url: str,
    headers: dict[str, str],
    report: Report,
    budget: float | None,
) -> None:
    """打一次 whoami。budget 模拟 Go 网关的客户端超时——超了就断连，这正是
    触发桥的 http.disconnect 取消、进而制造 cancelling 窗口的动作。"""
    started = time.perf_counter()
    try:
        if budget is None:
            response = await client.get(url, headers=headers)
        else:
            response = await asyncio.wait_for(
                client.get(url, headers=headers), timeout=budget
            )
    except asyncio.TimeoutError:
        report.add(time.perf_counter() - started, 0, f"client-abort (>{budget}s)")
        return
    except httpx.HTTPError as exc:
        report.add(time.perf_counter() - started, 0, f"transport {type(exc).__name__}")
        return
    report.add(
        time.perf_counter() - started,
        response.status_code,
        classify(response.status_code, response.content),
    )


def make_client(args: argparse.Namespace, concurrency: int) -> httpx.AsyncClient:
    # 连接池要够宽，否则压的是本地连接数而不是服务端的闸。
    limits = httpx.Limits(
        max_connections=max(concurrency * 2, 64),
        max_keepalive_connections=max(concurrency * 2, 64),
    )
    return httpx.AsyncClient(
        timeout=httpx.Timeout(args.timeout),
        limits=limits,
        trust_env=False,  # 别被 shell 里的 HTTP_PROXY 劫持去走代理
    )


async def run_steady(args: argparse.Namespace, tokens: list[str | None]) -> Report:
    url = args.url.rstrip("/") + WHOAMI_PATH
    report = Report()
    deadline = time.perf_counter() + args.duration
    counter = 0
    lock = asyncio.Lock()

    async def worker() -> None:
        nonlocal counter
        async with make_client(args, args.concurrency) as client:
            while time.perf_counter() < deadline:
                async with lock:
                    token = tokens[counter % len(tokens)]
                    counter += 1
                await one_call(
                    client, url, build_headers(token, args.cookie), report, args.budget
                )
                if args.pause:
                    await asyncio.sleep(args.pause)

    started = time.perf_counter()
    await asyncio.gather(*(worker() for _ in range(args.concurrency)))
    report.wall = time.perf_counter() - started
    return report


async def run_ramp(args: argparse.Namespace, tokens: list[str | None]) -> None:
    url = args.url.rstrip("/") + WHOAMI_PATH
    print(
        f"逐级加压 {args.step} → {args.max_concurrency}，每级 {args.hold}s，"
        f"{len(tokens)} 个凭据"
    )
    print(f"{'并发':>6} {'req/s':>8} {'成功率':>8} {'p95 ms':>8}  首个非 200")
    knee: int | None = None
    for concurrency in range(args.step, args.max_concurrency + 1, args.step):
        report = Report()
        async with make_client(args, concurrency) as client:
            deadline = time.perf_counter() + args.hold
            counter = 0

            async def worker(slot: int) -> None:
                nonlocal counter
                while time.perf_counter() < deadline:
                    token = tokens[(slot + counter) % len(tokens)]
                    counter += 1
                    await one_call(
                        client,
                        url,
                        build_headers(token, args.cookie),
                        report,
                        args.budget,
                    )

            started = time.perf_counter()
            await asyncio.gather(*(worker(i) for i in range(concurrency)))
            report.wall = time.perf_counter() - started

        total = len(report.samples) or 1
        failures = Counter(s.label for s in report.samples if s.status != 200)
        first = failures.most_common(1)[0][0] if failures else "-"
        print(
            f"{concurrency:>6} {total / report.wall:>8.1f} "
            f"{report.ok / total:>7.1%} {report.percentile(95) * 1000:>8.0f}  {first}"
        )
        if knee is None and report.ok < total:
            knee = concurrency
    if knee is not None:
        print(f"\n拐点：并发 {knee} 时开始出现非 200")
    else:
        print(f"\n到 {args.max_concurrency} 并发仍全绿，加大 --max-concurrency 再试")


async def run_storm(args: argparse.Namespace, tokens: list[str | None]) -> Report:
    """复现 refresh busy：同一 token 一批并发 → 在客户端预算处集体中断 →
    立刻重试。中断让最后一个 waiter 离开，singleflight 任务被 cancel；
    紧接着的重试就会撞上 task.cancelling()。"""
    url = args.url.rstrip("/") + WHOAMI_PATH
    token = tokens[0]
    headers = build_headers(token, args.cookie)
    report = Report()
    aborted = 0
    started = time.perf_counter()
    async with make_client(args, args.burst) as client:
        for round_index in range(args.rounds):
            burst = Report()
            await asyncio.gather(
                *(
                    one_call(client, url, headers, burst, args.budget)
                    for _ in range(args.burst)
                )
            )
            aborted += sum(1 for s in burst.samples if s.label.startswith("client-abort"))
            report.samples.extend(burst.samples)
            # 不留间隔：重试必须落在取消窗口内才有意义。
            retry = Report()
            await asyncio.gather(
                *(
                    one_call(client, url, headers, retry, args.budget)
                    for _ in range(args.burst)
                )
            )
            report.samples.extend(retry.samples)
            if args.verbose:
                labels = Counter(s.label for s in retry.samples)
                print(f"  round {round_index + 1:>3} 重试批：{dict(labels)}")
    report.wall = time.perf_counter() - started
    print(f"\n客户端主动中断 {aborted} 次（这是制造取消窗口的动作）")
    return report


def load_tokens(args: argparse.Namespace) -> list[str | None]:
    tokens: list[str] = list(args.token or [])
    if args.tokens_file:
        path = Path(args.tokens_file).expanduser()
        tokens.extend(
            line.strip()
            for line in path.read_text(encoding="utf-8").splitlines()
            if line.strip() and not line.startswith("#")
        )
    if tokens:
        return list(tokens)
    if args.cookie:
        return [None]
    sys.exit("需要 --token / --tokens-file / --cookie 之一，whoami 不接受匿名请求")


def main() -> None:
    parser = argparse.ArgumentParser(
        description="压测 /api/internal/whoami（私有鉴权桥）",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=__doc__,
    )
    parser.add_argument(
        "mode", choices=["steady", "ramp", "storm"], help="压测模式"
    )
    parser.add_argument(
        "--url",
        default="http://127.0.0.1:18020",
        help="Python 监听地址，不是 nginx（默认 %(default)s）",
    )
    parser.add_argument(
        "--token", action="append", help="Bearer 凭据，可重复；不同 token 才占不同验证槽"
    )
    parser.add_argument("--tokens-file", help="每行一个凭据的文件，# 开头为注释")
    parser.add_argument("--cookie", help="完整 Cookie 头，如 'blade_session=eyJ...'")
    parser.add_argument(
        "--budget",
        type=float,
        default=2.0,
        help="客户端预算秒数，超了就断连；对齐 Go 网关的 2s（默认 %(default)s，设 0 关闭）",
    )
    parser.add_argument(
        "--timeout", type=float, default=65.0, help="httpx 硬超时（默认 %(default)s）"
    )
    parser.add_argument("--concurrency", type=int, default=32, help="steady 并发数")
    parser.add_argument("--duration", type=float, default=15.0, help="steady 时长秒")
    parser.add_argument("--pause", type=float, default=0.0, help="steady 每次请求后停顿秒")
    parser.add_argument("--max-concurrency", type=int, default=64, help="ramp 最大并发")
    parser.add_argument("--step", type=int, default=8, help="ramp 每级增量")
    parser.add_argument("--hold", type=float, default=4.0, help="ramp 每级持续秒")
    parser.add_argument("--burst", type=int, default=16, help="storm 每批并发数")
    parser.add_argument("--rounds", type=int, default=20, help="storm 轮数")
    parser.add_argument("--verbose", action="store_true", help="storm 打印每轮重试分布")
    args = parser.parse_args()

    if args.budget is not None and args.budget <= 0:
        args.budget = None
    tokens = load_tokens(args)

    print(f"目标 {args.url.rstrip('/')}{WHOAMI_PATH}")
    print(
        f"凭据 {len(tokens)} 份"
        + ("（cookie）" if tokens == [None] else "")
        + f"  客户端预算 {args.budget if args.budget else '不限'}"
    )
    if len(tokens) < 20 and args.mode != "storm":
        print(
            "提示：verify 槽按 token 去重，只有 ≥20 份不同凭据才可能压出 "
            "'authentication refresh is busy'；凭据不足时先撞到的会是 "
            "provision 全局锁或桥的在途上限。"
        )

    if args.mode == "ramp":
        asyncio.run(run_ramp(args, tokens))
        return
    runner = run_steady if args.mode == "steady" else run_storm
    report = asyncio.run(runner(args, tokens))
    report.render(f"{args.mode} 结果")


if __name__ == "__main__":
    main()
