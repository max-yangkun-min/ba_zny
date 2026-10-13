import ModalShell from "../components/ModalShell";
// ============================================================
// 持仓监控（参考稿 05/06/07）
// - 4 个指标卡：持仓市值 / 浮动盈亏 / 预警条件 / 回撤阈值
// - 我的持仓表格（成本/现价、持仓/可卖、浮动盈亏、状态）
// - 选中持仓的分时图（标注最高价与 VWAP）
// - 右侧：高点风险监测（冲高回撤 / VWAP 下破 / 量价与行业同步转弱）
// - 添加持仓 / 调整信号参数 弹窗
//
// 数据：实时行情走 /api/gap-up/quote/<code>，分时走 /api/gap-up/intraday/<code>
// ============================================================

import { useEffect, useMemo, useState, useRef } from "react";
import { Header } from "../components/ui";
import { assessHighRisk, shanghaiNow, DEFAULT_PARAMS, type SignalParams, type HighRiskResult } from "../utils/highRisk";
import { useAppData, getHoldings, addHolding as persistHolding, updateHolding as persistHoldingUpdate, deleteHolding as deleteStoredHolding } from "../store";

/** 持仓记录（本地存储，手工录入） */
interface Holding {
  id?: string;
  code: string;
  name: string;
  cost: number;
  qty: number;
}

const LS_PARAMS = "gap-up.signalParams";

function loadParams(): SignalParams {
  try {
    const v = localStorage.getItem(LS_PARAMS);
    return v ? { ...DEFAULT_PARAMS, ...JSON.parse(v) } : DEFAULT_PARAMS;
  } catch { return DEFAULT_PARAMS; }
}

export default function HoldingsPage() {
  // 追加第2轮（监工纠偏）：主存储改为【应用数据库】——页面以 数据库 记录为主，
  // localStorage 仅作迁移来源/备份，不再是主路径；查询失败明确显示，绝不冒充空表。
  const [holdings, setHoldings] = useState<Holding[]>([]);
  const [loadErr, setLoadErr] = useState("");
  const [opErr, setOpErr] = useState("");
  const [dataReady, setDataReady] = useState(false);

  const refreshHoldings = async () => {
    setLoadErr("");
    try {
      const list = await getHoldings();
      setHoldings(list.map(h => ({...h, name: h.name || h.code, cost: h.cost ?? 0, qty: h.qty ?? 0})));
      setDataReady(true);
    } catch (e: any) {
      setDataReady(false);
      setLoadErr(`持仓读取失败：${e?.message || e}（不是空表，稍后重试）`);
    }
  };

  const [params, setParams] = useState<SignalParams>(() => loadParams());
  const [quotes, setQuotes] = useState<Record<string, any>>({});
  const [intraday, setIntraday] = useState<Record<string, any[]>>({});
  const [activeCode, setActiveCode] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [paramOpen, setParamOpen] = useState(false);
  const [paused, setPaused] = useState(false);
  const [err, setErr] = useState("");
  const [lastPullTs, setLastPullTs] = useState(0);
  const [intradayMeta, setIntradayMeta] = useState<{date: string; vwapValid: boolean; sourceTime: string; code: string} | null>(null);
  const [intradayErr, setIntradayErr] = useState("");
  const timer = useRef<number | null>(null);
  const [clock, setClock] = useState(Date.now());
  const [calendar, setCalendar] = useState<{days: string[]; fetchedAt: number} | null>(null);
  useEffect(() => {
    const refresh = () => fetch("/api/gap-up/trading-calendar", {cache: "no-store"}).then(r => { if (!r.ok) throw new Error(); return r.json(); }).then(d => setCalendar({days: d.days || [], fetchedAt: Date.now()})).catch(() => setCalendar(null));
    void refresh();
    const t = window.setInterval(() => { setClock(Date.now()); }, 1000);
    const c = window.setInterval(refresh, 240000);
    return () => { clearInterval(t); clearInterval(c); };
  }, []);

  // 持久化（追加第2轮）：初始加载 数据库；localStorage 仅迁移来源，不再自动回写主存储
  useEffect(() => { void refreshHoldings(); }, []);
  useEffect(() => { try { localStorage.setItem(LS_PARAMS, JSON.stringify(params)); } catch { /* ignore */ } }, [params]);

  // 默认选中第一只
  useEffect(() => {
    if (!activeCode && holdings.length > 0) setActiveCode(holdings[0].code);
  }, [holdings, activeCode]);

  /** 拉取实时行情（10 秒轮询；A05：失败清除该股有效报价，不沿用旧值） */
  useEffect(() => {
    if (paused || holdings.length === 0) return;
    let cancelled = false;

    const pull = async () => {
      // A05：本轮未成功的股，从报价表中【移除】而非保留旧值冒充最新
      const next: Record<string, any> = {};
      await Promise.all(
        holdings.map(async (h) => {
          try {
            const r = await fetch(`/api/gap-up/quote/${h.code}`);
            if (!r.ok) return;                    // 失败 → 不写入，旧报价由下方整体替换清除
            const d = await r.json();
            if (d && typeof d.last === "number" && d.last > 0) next[h.code] = d;
          } catch { /* 单只失败 → 该股本轮无有效报价 */ }
        })
      );
      if (!cancelled) {
        // 整表替换：本轮拉取成功的才保留（失败/缺失的股回到「无报价」状态）
        setQuotes(next);
        setErr(Object.keys(next).length < holdings.length ? "部分行情不可用，10 秒后自动重试；可点击刷新" : "");
        setLastPullTs(Date.now());
      }
    };

    const visible = () => { if (!document.hidden) void pull(); };
    document.addEventListener("visibilitychange", visible);
    pull();
    timer.current = window.setInterval(pull, 10000);
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", visible);
      if (timer.current) window.clearInterval(timer.current);
    };
  }, [holdings, paused]);

  /** 分时与报价同一轮询（A04/A06：选中股每轮一起拉；带日期/时效校验） */
  useEffect(() => {
    if (paused || !activeCode || holdings.length === 0) return;
    let cancelled = false;

    const pullIntraday = async () => {
      try {
        const r = await fetch(`/api/gap-up/intraday/${activeCode}`);
        if (!r.ok) {
          if (!cancelled) {
            // 追加第2轮：拉取失败必须【清除该股旧分时】，不留旧值冒充最新
            setIntraday((p) => { const n = { ...p }; delete n[activeCode]; return n; });
            setIntradayMeta(null);
            setIntradayErr("分时拉取失败，已清旧分时");
          }
          return;
        }
        const d = await r.json();
        if (cancelled) return;
        if (!Array.isArray(d?.points) || d.points.length === 0) {
          setIntraday((p) => { const n = { ...p }; delete n[activeCode]; return n; });
          setIntradayMeta(null);
          setIntradayErr("分时数据为空，已清旧分时");
          return;
        }
        // 追加第2轮：分时用【该分时源自己的日期】（Asia/Shanghai，非请求/UTC日历）
        const { date: shToday } = shanghaiNow();
        const dDate = typeof d.date === "string" ? d.date : "";
        if (!dDate) {
          setIntraday((p) => { const n = { ...p }; delete n[activeCode]; return n; });
          setIntradayMeta(null);
          setIntradayErr(dDate ? `分时数据非今日（${dDate}），已清旧分时` : "分时源日期未知，已清旧分时");
          return;
        }
        setIntraday((p) => ({ ...p, [activeCode]: d.points }));
        setIntradayMeta({
          date: dDate,
          code: activeCode,
          vwapValid: d.vwap_valid === true,
          sourceTime: typeof d.source_time === "string" ? d.source_time : "",
        });
        setIntradayErr(dDate !== shToday ? `最近交易日分时：${dDate}，仅供查看，不产生实时信号` : "");
      } catch {
        if (!cancelled) {
          // 追加第2轮：异常同样清旧分时，失败明确显示，不冒充最新
          setIntraday((p) => { const n = { ...p }; delete n[activeCode]; return n; });
          setIntradayMeta(null);
          setIntradayErr("分时拉取异常，已清旧分时");
        }
      }
    };

    const visible = () => { if (!document.hidden) void pullIntraday(); };
    document.addEventListener("visibilitychange", visible);
    pullIntraday();
    const t = window.setInterval(pullIntraday, 10000);
    return () => { cancelled = true; document.removeEventListener("visibilitychange", visible); window.clearInterval(t); };
  }, [activeCode, paused, holdings.length, lastPullTs]);

  // ---- 汇总指标（A06：没有效报价的股不贡献市值/盈亏，不以成本兜底；全部无报价→“—”）----
  const total = useMemo(() => {
    let marketValue = 0;
    let pnl = 0;
    let cost = 0;
    let priced = 0;
    for (const h of holdings) {
      const q = quotes[h.code];
      cost += h.cost * h.qty;
      // 仅当该股当前持有【本轮拉取】的有效报价时才计入；失败/缺失不贡献、不兌底
      if (q && typeof q.last === "number" && q.last > 0) {
        marketValue += q.last * h.qty;
        pnl += (q.last - h.cost) * h.qty;
        priced++;
      }
    }
    return {
      marketValue: priced > 0 && priced === holdings.length ? marketValue : null,
      pnl: priced > 0 && priced === holdings.length && holdings.every(h => h.cost > 0 && h.qty > 0) ? pnl : null,
      cost: holdings.length > 0 ? cost : null,
      priced,
    };
  }, [holdings, quotes]);

  const active = holdings.find((h) => h.code === activeCode) ?? null;
  // A04：「更新于」显示行情源时间（quote.time，腾讯 f[30]），不用请求时间冒充
  const lastQuoteSourceTime = useMemo(() => {
    const raw = (activeCode && quotes[activeCode]?.time) ||
      Object.values(quotes).map((q: any) => q?.time || "").sort().slice(-1)[0] || "";
    const s = String(raw);
    if (/^\d{14}$/.test(s)) {
      return `${s.slice(4,6)}-${s.slice(6,8)} ${s.slice(8,10)}:${s.slice(10,12)}:${s.slice(12,14)}`;
    }
    return s || "";
  }, [quotes, activeCode]);
  const risk: HighRiskResult | null = useMemo(() => {
    if (!active) return null;
    // 追加第2轮：vwap_valid=false（新浪源无成交额）时，把分时点的 avg/amount 清空传入，
    // 引擎内拿不到真实量额 → VWAP=null，不输出 VWAP/均价线信号（绝不用价格平均数近似）
    const rawPts = intraday[active.code] ?? [];
    const pts = intradayMeta && !intradayMeta.vwapValid
      ? rawPts.map((p: any) => ({ ...p, avg: null, amount: null }))
      : rawPts;
    return assessHighRisk(paused ? null : quotes[active.code], pts, params, { now: new Date(clock), tradingDays: calendar?.days, calendarFetchedAt: calendar?.fetchedAt, intraday: intradayMeta });
  }, [active, quotes, intraday, intradayMeta, params, calendar, clock, activeCode, paused]);

  // 追加第2轮：新增/删除都写 数据库（主存储）；写库失败 → 明确显示、不装保存成功、不套用本地值
  const addHolding = async (h: Holding) => {
    setOpErr("");
    try {
      const dup = holdings.some((x) => x.code === h.code);
      if (dup) { setOpErr(`持仓 ${h.code} 已存在，未重复添加`); return; }
      await persistHolding(h.code, h.name, { cost: h.cost, qty: h.qty });
      await refreshHoldings();       // 以 数据库 读回为准，不套本地假值
      setActiveCode(h.code);
      setAddOpen(false);
    } catch (e: any) {
      setOpErr(`保存持仓失败：${e?.message || e}（未保存成功）`);
    }
  };
  const removeHolding = async (code: string) => {
    setOpErr("");
    const target = holdings.find((x) => x.code === code);
    if (!target?.id) { setOpErr(`未找到 ${code} 的 数据库 记录，未删除`); return; }
    try {
      await deleteStoredHolding(target.id);
      await refreshHoldings();
      if (activeCode === code) setActiveCode(null);
    } catch (e: any) {
      setOpErr(`删除持仓失败：${e?.message || e}（未删除）`);
    }
  };

  return (
    <div className="space-y-6">
      <Header
        title="持仓监控"
        sub="观察冲高后的风险变化，保留每一次信号的证据。"
        action={
          <div className="flex items-center gap-2">
            <button className="btn-line !text-xs" onClick={() => setAddOpen(true)}>+ 添加持仓</button>
            <button className="btn-dark !text-xs" onClick={() => setPaused(!paused)}>
              {paused ? "继续监控" : "暂停监控"}
            </button>
          </div>
        }
      />

      <div className="text-xs text-ink-500">
        <span className="text-brand mr-1">●</span>
        {paused ? "监控已暂停" : "公开行情每 10 秒刷新；源时间过期时禁信号"} · 卖出动作仍需本人执行
        {intradayErr && <span className="text-bull ml-2">{intradayErr}</span>}
        {err && <span className="text-bull ml-2">{err}</span>}
        {loadErr && <span role="alert" className="text-bull ml-2">{loadErr}<button className="btn-line ml-2" onClick={refreshHoldings}>重试读取</button></span>}
        {opErr && <span className="text-bull ml-2">{opErr}</span>}
        {!dataReady && !loadErr && <span className="text-ink-400 ml-2">· 持仓数据加载中…</span>}
      </div>

      {/* 指标卡 */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-0 border border-line rounded-lg divide-x divide-line overflow-hidden bg-white">
        <Metric label="持仓市值" value={total.marketValue !== null ? fmtMoney(total.marketValue) : "—"} sub={total.marketValue !== null ? `按实时行情估算（${total.priced}/${holdings.length} 只有价）` : "无有效报价，不以成本兌底"} />
        <Metric
          label="浮动盈亏"
          value={total.pnl !== null ? `${total.pnl >= 0 ? "+" : ""}${fmtMoney(total.pnl)}` : "—"}
          sub={total.cost !== null ? `成本 ${fmtMoney(total.cost)}` : "手工录入持仓后计算"}
          tone={total.pnl !== null && total.pnl >= 0 ? "bull" : "bear"}
        />
        <Metric label="预警条件" value={risk ? risk.stateLabel : "—"} sub={risk ? (risk.stale ? risk.staleReason : `${risk.signals.filter(s=>s.hit).length} 项信号触发`) : "等待数据"} />
        <Metric label="回撤阈值" value={`${params.drawdownPct}%`} sub="可在信号参数中调整" />
      </div>

      <div className="grid xl:grid-cols-[1fr_380px] gap-6 items-start">
        <div className="space-y-6">
          {/* 持仓表格 */}
          <div className="card">
            <div className="px-6 py-4 border-b border-line flex items-center justify-between">
              <h2 className="sec-title">我的持仓</h2>
              <span className="text-2xs text-ink-400">
                {paused ? "已暂停" : holdings.length ? `更新于 ${lastQuoteSourceTime || "—"}（行情源时间）` : "暂无持仓行情"}
              </span>
            </div>

            {holdings.length === 0 ? (
              <div className="px-6 py-14 text-center">
                <div className="text-sm text-ink-500">还没有持仓记录</div>
                <div className="text-2xs text-ink-400 mt-2">点击右上「添加持仓」录入股票代码、成本价与数量</div>
              </div>
            ) : (
              <table className="tbl mobile-stock-list">
                <thead>
                  <tr>
                    <th>股票</th>
                    <th className="text-right">成本 / 现价</th>
                    <th className="text-right">持仓 / 可卖</th>
                    <th className="text-right">浮动盈亏</th>
                    <th className="text-right">状态</th>
                    <th className="w-[60px]"></th>
                  </tr>
                </thead>
                <tbody>
                  {holdings.map((h) => {
                    const q = quotes[h.code];
                    const last = typeof q?.last === "number" && q.last > 0 ? q.last : null;
                    // A06：无有效报价 → 盈亏不计算（显示「—」），不以成本兌底
                    const pnl = last !== null && h.cost > 0 && h.qty > 0 ? (last - h.cost) * h.qty : null;
                    const r = assessHighRisk(q, intraday[h.code] ?? [], params);
                    const activeRow = h.code === activeCode;
                    return (
                      <tr
                        key={h.code}
                        className={`cursor-pointer ${activeRow ? "row-hot bg-brand-soft/40" : ""}`}
                        tabIndex={0}
                        aria-label={`查看${h.name || h.code}持仓监控`}
                        onKeyDown={e => { if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); setActiveCode(h.code); } }}
                        onClick={() => setActiveCode(h.code)}
                      >
                        <td data-label="股票">
                          <div className="text-sm font-medium text-ink-900">{h.name || h.code}</div>
                          <div className="text-2xs text-ink-400 mt-0.5">{h.code}</div>
                        </td>
                        <td data-label="成本 / 现价" className="text-right tabular-nums">
                          <div className="text-xs text-ink-500">{h.cost > 0 ? h.cost.toFixed(2) : "—"}</div>
                          <div className="text-sm text-ink-900">{last !== null ? last.toFixed(2) : "—"}</div>
                        </td>
                        <td data-label="持仓 / 可卖" className="text-right tabular-nums text-sm">
                          {h.qty} / {h.qty}
                        </td>
                        <td data-label="浮动盈亏" className={`text-right tabular-nums text-sm ${pnl !== null && pnl >= 0 ? "text-bull" : "text-bear"}`}>
                          {pnl !== null ? `${pnl >= 0 ? "+" : ""}${pnl.toFixed(2)}` : "—"}
                        </td>
                        <td data-label="监控状态" className="text-right">
                          {r ? (
                            r.stale ? (
                              <span className="chip chip-neutral" title={r.staleReason}>行情过期</span>
                            ) : (
                              <span className={r.state === "hold" ? "chip chip-neutral" : "chip chip-bull"}>
                                {r.stateLabel}
                              </span>
                            )
                          ) : (
                            <span className="text-2xs text-ink-400">—</span>
                          )}
                        </td>
                        <td data-label="操作" className="text-right">
                          <button
                            className="text-ink-300 hover:text-bull text-sm"
                            onClick={(e) => { e.stopPropagation(); removeHolding(h.code); }}
                            title="删除"
                          >
                            ✕
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>

          {/* 分时图 */}
          {active && (
            <div className="card">
              <div className="px-6 py-4 border-b border-line flex items-center justify-between">
                <h2 className="sec-title">{active.name || active.code} · 分时</h2>
                <span className="text-2xs text-ink-400">
                  {intraday[active.code]?.length ? `${intraday[active.code].length} 个数据点` : "加载中…"}
                </span>
              </div>
              <div className="px-6 py-5">
                <IntradayChart
                  points={intraday[active.code] ?? []}
                  prevClose={quotes[active.code]?.prev_close}
                  high={risk?.high}
                  vwap={risk?.vwap ?? null}
                />
              </div>
            </div>
          )}
        </div>

        {/* 右侧：高点风险监测 */}
        <div className="card">
          <div className="px-6 py-4 border-b border-line flex items-center justify-between">
            <h2 className="sec-title">高点风险监测</h2>
            <span className="text-2xs text-ink-400 border border-line rounded px-2 py-0.5">
              {risk ? risk.stateLabel : "候选规则"}
            </span>
          </div>

          {!risk ? (
            <div className="px-6 py-10 text-center text-xs text-ink-400">
              选择持仓后显示风险信号
            </div>
          ) : (
            <>
              {/* 当前状态 */}
              <div className="px-6 py-5 border-b border-line">
                <div className="flex items-baseline justify-between">
                  <span className="text-sm text-ink-500">当前价</span>
                  <span className="text-2xl font-semibold tabular-nums text-ink-900">
                    {Number.isFinite(risk.last) ? risk.last.toFixed(2) : "—"}
                  </span>
                </div>
                <div className="flex items-baseline justify-between mt-2">
                  <span className="text-2xs text-ink-400">当日最高 / 回撤</span>
                  <span className="text-xs tabular-nums text-ink-600">
                    {Number.isFinite(risk.high) ? risk.high.toFixed(2) : "—"} / {Number.isFinite(risk.drawdownPct) ? `${risk.drawdownPct.toFixed(2)}%` : "—"}
                  </span>
                </div>
                {risk.vwap !== null && (
                  <div className="flex items-baseline justify-between mt-1">
                    <span className="text-2xs text-ink-400">VWAP（分时均价）</span>
                    <span className="text-xs tabular-nums text-ink-600">{risk.vwap.toFixed(2)}</span>
                  </div>
                )}
              </div>

              {/* 信号明细 */}
              <div className="divide-y divide-line">
                {risk.signals.map((s) => (
                  <div key={s.key} className="px-6 py-4">
                    <div className="flex items-center justify-between gap-3 mb-1.5">
                      <span className="text-sm text-ink-900">{s.name}</span>
                      <span className={s.hit ? "chip chip-bull" : "chip chip-neutral"}>
                        {s.hit ? "已触发" : "未触发"}
                      </span>
                    </div>
                    <div className="text-xs text-ink-500 leading-relaxed">{s.detail}</div>
                  </div>
                ))}
              </div>

              {/* 建议动作 */}
              <div className="px-6 py-4 bg-brand-soft border-t border-line">
                <div className="text-xs text-bull leading-relaxed">
                  <b>{risk.stateLabel}：</b>{risk.action}
                </div>
              </div>

              <div className="px-6 py-4 border-t border-line">
                <div className="bg-brand-soft rounded p-3 text-2xs text-bull leading-relaxed mb-3">
                  全天最高点只能事后确认。当前组合规则未经回测，不代表已经具备预测准确率。
                </div>
                <button className="btn-line w-full !text-xs" onClick={() => setParamOpen(true)}>
                  调整信号参数
                </button>
                <div className="text-2xs text-ink-400 mt-3 leading-relaxed">
                  行情过期时停止生成信号。无可卖数量时不生成可执行卖出动作。
                </div>
              </div>
            </>
          )}
        </div>
      </div>

      {addOpen && <AddHoldingModal onClose={() => setAddOpen(false)} onSubmit={addHolding} />}
      {paramOpen && (
        <ParamModal
          params={params}
          onClose={() => setParamOpen(false)}
          onApply={(p) => { setParams(p); setParamOpen(false); }}
        />
      )}
    </div>
  );
}

/* ---------------- 分时图（SVG，标注最高价与 VWAP） ---------------- */
function IntradayChart({
  points, prevClose, high, vwap,
}: {
  points: Array<{ t?: string; price?: number; avg?: number | null; amount?: number | null; vol?: number }>;
  prevClose?: number;
  high?: number;
  vwap?: number | null;
}) {
  if (!points || points.length < 2) {
    return <div className="h-52 flex items-center justify-center text-xs text-ink-400">分时数据加载中…</div>;
  }

  const prices = points.map((p) => p.price).filter((v): v is number => typeof v === "number");
  if (prices.length < 2) {
    return <div className="h-52 flex items-center justify-center text-xs text-ink-400">暂无有效分时价</div>;
  }

  const W = 800, H = 220, PAD = 24;
  const maxP = Math.max(...prices, ...(high ? [high] : []));
  const minP = Math.min(...prices, ...(prevClose ? [prevClose] : []));
  const span = Math.max(maxP - minP, 0.01);
  const x = (i: number) => PAD + (i / (prices.length - 1)) * (W - PAD * 2);
  const y = (v: number) => PAD + (1 - (v - minP) / span) * (H - PAD * 2);

  const path = prices.map((v, i) => `${i === 0 ? "M" : "L"}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(" ");
  const avgPath = points.some((p) => typeof p.avg === "number")
    ? points
        .map((p, i) => (typeof p.avg === "number" ? `${i === 0 ? "M" : "L"}${x(i).toFixed(1)},${y(p.avg).toFixed(1)}` : ""))
        .filter(Boolean)
        .join(" ")
    : "";

  // 最高点位置
  const hiIdx = prices.indexOf(Math.max(...prices));
  const hiVal = prices[hiIdx];

  return (
    <div>
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full h-56">
        {/* 昨收基准线 */}
        {prevClose !== undefined && (
          <line x1={PAD} x2={W - PAD} y1={y(prevClose)} y2={y(prevClose)}
                stroke="#DEDEDE" strokeWidth="1" strokeDasharray="4 4" />
        )}
        {/* VWAP 线 */}
        {vwap != null && (
          <line x1={PAD} x2={W - PAD} y1={y(vwap)} y2={y(vwap)}
                stroke="#9B9B9B" strokeWidth="1" strokeDasharray="3 3" />
        )}
        {/* 价格线 */}
        <path d={path} fill="none" stroke="#C8102E" strokeWidth="2" strokeLinejoin="round" />
        {/* 均价线 */}
        {avgPath && <path d={avgPath} fill="none" stroke="#9B9B9B" strokeWidth="1.5" />}
        {/* 最高点标记 */}
        <circle cx={x(hiIdx)} cy={y(hiVal)} r="4" fill="#C8102E" />
      </svg>
      <div className="flex items-center justify-between text-2xs text-ink-400 mt-1">
        <span>开盘 09:30</span>
        <span className="flex items-center gap-4">
          <span className="flex items-center gap-1.5">
            <span className="inline-block w-4 h-0.5 bg-brand" />价格
          </span>
          <span className="flex items-center gap-1.5">
            <span className="inline-block w-4 h-0.5 bg-ink-400" />{avgPath || vwap != null ? "VWAP（真实量额）" : "VWAP 数据不足"}
          </span>
          <span className="text-bull">最高 {hiVal.toFixed(2)}</span>
        </span>
        <span>收盘 15:00</span>
      </div>
    </div>
  );
}

/* ---------------- 指标卡 ---------------- */
function Metric({ label, value, sub, tone }: { label: string; value: string; sub?: string; tone?: "bull" | "bear" }) {
  const color = tone === "bull" ? "text-bull" : tone === "bear" ? "text-bear" : "text-ink-900";
  return (
    <div className="px-6 py-5">
      <div className="text-xs text-ink-500">{label}</div>
      <div className={`text-2xl font-semibold tabular-nums mt-2.5 ${color}`}>{value}</div>
      {sub && <div className="text-2xs text-ink-400 mt-2">{sub}</div>}
    </div>
  );
}

/* ---------------- 添加持仓弹窗 ---------------- */
function AddHoldingModal({ onClose, onSubmit }: { onClose: () => void; onSubmit: (h: Holding) => void }) {
  const [code, setCode] = useState("");
  const [name, setName] = useState("");
  const [cost, setCost] = useState("");
  const [qty, setQty] = useState("");
  const [busy, setBusy] = useState(false);

  // 输入代码后自动带出名称与现价
  const lookup = async () => {
    const c = code.trim();
    if (!/^\d{6}$/.test(c)) return;
    setBusy(true);
    try {
      const r = await fetch(`/api/gap-up/quote/${c}`);
      if (r.ok) {
        const d = await r.json();
        if (d?.name) setName(d.name);
        // 成本由用户实际成交录入，不以最新报价填充。
      }
    } catch { /* ignore */ }
    setBusy(false);
  };

  const ok = /^\d{6}$/.test(code.trim()) && parseFloat(cost) > 0 && parseInt(qty) > 0;

  return (
    <Modal title="添加持仓" onClose={onClose}>
      <p className="text-xs text-ink-500 mb-5">手工录入；初始现价等于成本，可卖数量等于持仓数量。</p>
      <div className="space-y-4">
        <div>
          <label className="label">股票代码（6 位）</label>
          <input
            className="input"
            value={code}
            onChange={(e) => setCode(e.target.value)}
            onBlur={lookup}
            placeholder="如 002371"
          />
          {busy && <div className="text-2xs text-ink-400 mt-1">查询中…</div>}
        </div>
        <div>
          <label className="label">股票名称</label>
          <input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="自动带出，可修改" />
        </div>
        <div className="grid grid-cols-2 gap-4">
          <div>
            <label className="label">成本价</label>
            <input className="input" value={cost} onChange={(e) => setCost(e.target.value)} placeholder="0.00" inputMode="decimal" />
          </div>
          <div>
            <label className="label">持仓数量</label>
            <input className="input" value={qty} onChange={(e) => setQty(e.target.value)} placeholder="0" inputMode="numeric" />
          </div>
        </div>
      </div>
      <div className="flex justify-end gap-2 mt-6">
        <button className="btn-line !text-xs" onClick={onClose}>取消</button>
        <button
          className="btn-primary !text-xs"
          disabled={!ok}
          onClick={() => onSubmit({ code: code.trim(), name: name.trim() || code.trim(), cost: parseFloat(cost), qty: parseInt(qty) })}
        >
          添加
        </button>
      </div>
    </Modal>
  );
}

/* ---------------- 信号参数弹窗 ---------------- */
function ParamModal({
  params, onClose, onApply,
}: { params: SignalParams; onClose: () => void; onApply: (p: SignalParams) => void }) {
  const [dd, setDd] = useState(String(params.drawdownPct));
  const [bars, setBars] = useState(String(params.vwapBars));
  const [vr, setVr] = useState(String(params.volShrinkRatio));

  return (
    <Modal title="冲高风险 · 参数" onClose={onClose}>
      <p className="text-xs text-ink-500 mb-5">候选演示参数，未经回测验证最优阈值。</p>
      <div>
        <label className="label">冲高回撤阈值（%）</label>
        <input className="input" value={dd} onChange={(e) => setDd(e.target.value)} inputMode="decimal" />
      </div>
      <div className="mt-4 grid grid-cols-2 gap-4">
        <div>
          <label className="label">VWAP 确认根数</label>
          <input className="input" value={bars} onChange={(e) => setBars(e.target.value)} inputMode="numeric" />
        </div>
        <div>
          <label className="label">量能萎缩比例</label>
          <input className="input" value={vr} onChange={(e) => setVr(e.target.value)} inputMode="decimal" />
        </div>
      </div>
      <div className="bg-canvas-soft rounded p-3 mt-5 text-2xs text-ink-500 leading-relaxed">
        确认条件：连续 3 根一分钟线未收回 VWAP。失效条件：重新站回均价线并恢复量能。
      </div>
      <div className="flex justify-end gap-2 mt-6">
        <button className="btn-line !text-xs" onClick={onClose}>取消</button>
        <button
          className="btn-primary !text-xs"
          onClick={() => onApply({
            drawdownPct: Math.max(0.1, parseFloat(dd) || DEFAULT_PARAMS.drawdownPct),
            vwapBars: Math.max(1, parseInt(bars) || DEFAULT_PARAMS.vwapBars),
            volShrinkRatio: Math.min(1, Math.max(0.1, parseFloat(vr) || DEFAULT_PARAMS.volShrinkRatio)),
          })}
        >
          应用参数
        </button>
      </div>
    </Modal>
  );
}

/* ---------------- 通用弹窗 ---------------- */
function Modal({ title, children, onClose }: { title: string; children: React.ReactNode; onClose: () => void }) {
  return (
    <ModalShell onClose={onClose} label="持仓对话框" className="max-w-md">
        <div className="px-6 py-4 border-b border-line flex items-center justify-between">
          <h3 className="text-base font-semibold text-ink-900">{title}</h3>
          <button aria-label="关闭对话框" className="text-ink-400 hover:text-ink-900" onClick={onClose}>✕</button>
        </div>
        <div className="px-6 py-5">{children}</div>
    </ModalShell>
  );
}

function fmtMoney(v: number): string {
  return v.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
