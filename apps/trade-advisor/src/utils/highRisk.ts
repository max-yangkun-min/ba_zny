// ============================================================
// 全天高点风险监测引擎（A04/A05/A06/A07/A09 对齐，2026-10-07）
// ------------------------------------------------------------
// 数据时效硬约束（用户确认）：
//  · 每条报价必须保留行情源时间（quote.time，来自腾讯 f[30]，非请求时间）
//  · 超过 60 秒 / 不是今天真实交易日 / 拉取失败 / 非交易时段
//    → 禁止输出任何卖出/强制卖出信号，过期标「行情过期」
//  · 失败清除该股有效报价（不沿用旧值冒充最新）
//  · 没有有效报价的市值/盈亏显示「—」，不能以成本价兜底
// VWAP（A07）：仅按真实成交额/成交量（amount/vol，单位：元/股）计算；
//    拿不到真实成交额 → vwap=null，不输出 VWAP 类信号，绝不用价格平均数冒充
// 带量杀跌（A09）：必须真检查分钟成交量（分时点的 vol），非交易时段不出信号
// 方法来源与免责同前：全天最高点只能事后确认；卖出动作由用户本人手工执行
// ============================================================

export type SellState = "stale" | "hold" | "near" | "confirm" | "force";

export interface HighRiskSignal {
  key: string;
  name: string;
  hit: boolean;
  detail: string;
  severity: 1 | 2 | 3;
}

export interface HighRiskResult {
  last: number;
  high: number;
  drawdownPct: number;
  vwap: number | null;
  changePct: number;
  sourceTime: string;
  sourceDate: string;
  stale: boolean;
  staleReason: string;
  state: SellState;
  stateLabel: string;
  reasons: string[];
  signals: HighRiskSignal[];
  action: string;
}

export interface SignalParams {
  drawdownPct: number;
  vwapBars: number;
  volShrinkRatio: number;
}

export const DEFAULT_PARAMS: SignalParams = {
  drawdownPct: 1.2,
  vwapBars: 3,
  volShrinkRatio: 0.8,
};

export const QUOTE_FRESH_SECONDS = 60;

/** 统一 Asia/Shanghai 时区（+08:00）；服务器/浏览器可能是 UTC，绝不能用本地时区解析 */
const TZ_OFFSET_MS = 8 * 3600 * 1000;

function parseSourceTime(raw: string, now = new Date()): {
  date: string; hhmm: string; ageSec: number | null;
} {
  const s = String(raw || "").trim();
  if (/^\d{14}$/.test(s)) {
    const iso = `${s.slice(0,4)}-${s.slice(4,6)}-${s.slice(6,8)}T${s.slice(8,10)}:${s.slice(10,12)}:${s.slice(12,14)}+08:00`;
    const t = new Date(iso);
    if (!isNaN(t.getTime())) {
      const ageSec = Math.floor((now.getTime() - t.getTime()) / 1000);
      return { date: s.slice(0,4)+"-"+s.slice(4,6)+"-"+s.slice(6,8), hhmm: s.slice(8,10)+s.slice(10,12), ageSec };
    }
  }
  const m = s.match(/(\d{1,2}):(\d{2})/);
  if (m) return { date: "", hhmm: m[1].padStart(2,"0")+m[2], ageSec: null };
  return { date: "", hhmm: "", ageSec: null };
}

export function shanghaiNow(now = new Date()): { date: string; hhmm: string } {
  const d = new Date(now.getTime() + TZ_OFFSET_MS);
  const p = (n: number) => String(n).padStart(2, "0");
  return {
    date: `${d.getUTCFullYear()}-${p(d.getUTCMonth()+1)}-${p(d.getUTCDate())}`,
    hhmm: p(d.getUTCHours()) + p(d.getUTCMinutes()),
  };
}

function isTradingSession(now = new Date()): boolean {
  const { hhmm } = shanghaiNow(now);
  return (hhmm >= "0930" && hhmm <= "1130") || (hhmm >= "1300" && hhmm <= "1500");
}

const VOLUME_DRY_RATIO = 0.5;

/**
 * 计算高点风险。数据时效不满足时返回 state="stale"（不出任何卖出信号）。
 * @param quote 源报价（last/high/prev_close/time；失败时传 null/undefined）
 * @param points 分时点（{t, price, avg?, vol?, amount?}；来自 /api/gap-up/intraday）
 * @param params 信号参数
 */
export function assessHighRisk(
  quote: any | null | undefined,
  points: Array<{ t?: string; price?: number; avg?: number | null; vol?: number; amount?: number | null }> = [],
  params: SignalParams = DEFAULT_PARAMS,
  context: { now?: Date; tradingDays?: string[]; calendarFetchedAt?: number; intraday?: { date: string; sourceTime: string; vwapValid: boolean; code?: string } | null } = {}
): HighRiskResult | null {
  const now = context.now ?? new Date();

  if (!quote || !Number.isFinite(quote.last) || quote.last <= 0) {
    return {
      last: NaN, high: NaN, drawdownPct: NaN, vwap: null, changePct: NaN,
      sourceTime: "", sourceDate: "", stale: true,
      staleReason: "行情拉取失败，无有效报价",
      state: "stale", stateLabel: "行情过期",
      reasons: [], signals: [],
      action: "无有效报价，禁止输出卖出信号；市值/盈亏显示「—」",
    };
  }

  const last: number = quote.last;
  const high: number = typeof quote.high === "number" && quote.high > 0 ? quote.high : last;
  const prevClose: number = typeof quote.prev_close === "number" && quote.prev_close > 0 ? quote.prev_close : last;
  const drawdownPct = high > 0 ? ((high - last) / high) * 100 : 0;
  const changePct = prevClose > 0 ? ((last - prevClose) / prevClose) * 100 : 0;

  const { date: srcDate, hhmm: srcHHMM, ageSec } = parseSourceTime(String(quote.time || ""), now);
  const sh = shanghaiNow(now);
  const staleChecks: string[] = [];
  if (!srcDate) staleChecks.push("行情源时间缺失或格式无法识别");
  if (ageSec !== null && ageSec < 0) {
    staleChecks.push(`行情源时间来自未来（${-ageSec}s 后），视为不可信`);
  } else if (ageSec !== null && ageSec > QUOTE_FRESH_SECONDS) {
    staleChecks.push(`行情源时间距今 ${ageSec}s，超过 ${QUOTE_FRESH_SECONDS}s 时效`);
  }
  if (srcDate && srcDate !== sh.date) staleChecks.push(`行情日期 ${srcDate} 不是今天（上海时区）`);
  if (!context.tradingDays?.includes(sh.date) || !context.calendarFetchedAt || now.getTime() - context.calendarFetchedAt > 300000) staleChecks.push("今天不是真实交易日（日历未知/周末/节假日）");
  if (!isTradingSession(now)) staleChecks.push("当前非 A 股连续交易时段（9:30-11:30 / 13:00-15:00，上海时区）");

  if (!Number.isFinite(quote.high) || quote.high <= 0 || !Number.isFinite(quote.prev_close) || quote.prev_close <= 0) staleChecks.push("报价关键字段缺失");
  const meta = context.intraday;
  const minuteTime = parseSourceTime(meta?.sourceTime || "", now);
  const minuteValid = !!meta && meta.date === sh.date && minuteTime.ageSec !== null && minuteTime.ageSec >= 0 && minuteTime.ageSec <= 90 && (!meta.code || meta.code === quote.code);
  if (!minuteValid) staleChecks.push("分时源日期/时效/代码不足，禁止组合信号");
  const stale = staleChecks.length > 0;

  let vwap: number | null = null;
  const validPts = points.filter(
    (p) => Number.isFinite(p.amount) && (p.amount as number) >= 0 &&
           Number.isFinite(p.vol) && (p.vol as number) >= 0
  );
  if (minuteValid && meta?.vwapValid && validPts.length === points.length && validPts.length > 0) {
    const cumAmt = validPts.reduce((s, p) => s + (p.amount as number), 0);
    const cumVol = validPts.reduce((s, p) => s + (p.vol as number), 0);
    if (cumVol > 0 && cumAmt > 0) vwap = cumAmt / cumVol;
  }

  const signals: HighRiskSignal[] = [];

  if (stale) {
    signals.push({
      key: "stale", name: "行情时效", hit: true, severity: 1,
      detail: staleChecks.join("；"),
    });
    return {
      last, high, drawdownPct, vwap, changePct,
      sourceTime: String(quote.time || ""), sourceDate: srcDate,
      stale: true, staleReason: staleChecks.join("；"),
      state: "stale", stateLabel: "行情过期",
      reasons: [],
      signals,
      action: "行情过期或非交易时段，禁止输出卖出/强制卖出信号；「更新于」显示源时间",
    };
  }


  {
    const hit = drawdownPct >= params.drawdownPct;
    signals.push({
      key: "drawdown", name: "冲高回撤", hit,
      severity: hit ? (drawdownPct >= params.drawdownPct * 1.5 ? 3 : 2) : 1,
      detail: hit
        ? `自当日最高 ${high.toFixed(2)} 回撤 ${drawdownPct.toFixed(2)}%，已达预警阈值 ${params.drawdownPct}%`
        : `当前回撤 ${drawdownPct.toFixed(2)}%，未达阈值 ${params.drawdownPct}%`,
    });
  }

  if (vwap !== null && points.length >= params.vwapBars) {
    const tail = points.slice(-params.vwapBars);
    let amount = 0, volume = 0;
    const averages = points.map(p => { amount += p.amount ?? 0; volume += p.vol ?? 0; return volume > 0 ? amount / volume : null; });
    const minuteOf = (p: typeof points[number]) => { const t = String(p.t || "").replace(":", ""); return /^\d{4}$/.test(t) ? Number(t.slice(0,2))*60 + Number(t.slice(2)) : NaN; };
    const consecutive = tail.every((p, i) => Number.isFinite(minuteOf(p)) && (i === 0 || minuteOf(p) - minuteOf(tail[i-1]) === 1));
    const belowAll = consecutive && tail.every((p, i) => Number.isFinite(p.price) && averages[points.length - tail.length + i] !== null && p.price! < averages[points.length - tail.length + i]!);
    signals.push({
      key: "vwap", name: "VWAP 下破确认", hit: belowAll,
      severity: belowAll ? 3 : 1,
      detail: belowAll
        ? `连续 ${params.vwapBars} 根分钟线收盘低于真实 VWAP ${vwap.toFixed(2)}，卖压确认`
        : `价格仍在真实 VWAP ${vwap.toFixed(2)} 上方或未形成连续下破`,
    });
  } else {
    signals.push({
      key: "vwap", name: "VWAP 下破确认", hit: false, severity: 1,
      detail: "无真实成交额/成交量数据，不输出 VWAP 类信号（不用价格平均数近似）",
    });
  }

  {
    let hit = false;
    let detail = "无真实分钟成交量数据，不评估量价背离";
    const vols = points.map((p) => p.vol).filter((v): v is number => typeof v === "number" && v > 0);
    if (vols.length >= 10) {
      const recent = vols.slice(-5).reduce((a, b) => a + b, 0) / 5;
      const prior = vols.slice(-10, -5).reduce((a, b) => a + b, 0) / 5;
      const nearHigh = high > 0 && last >= high * 0.995;
      if (nearHigh && prior > 0 && recent < prior * params.volShrinkRatio) {
        hit = true;
        detail = `价格贴近当日高点，但近 5 分钟量能仅为前段的 ${((recent / prior) * 100).toFixed(0)}%，量价背离`;
      } else if (!(nearHigh && prior > 0)) {
        detail = "未出现「创新高不放量」的背离形态";
      }
    }
    signals.push({ key: "volprice", name: "量价背离", hit, severity: hit ? 2 : 1, detail });
  }

  if (vwap !== null) {
    const below = last < vwap;
    signals.push({
      key: "ma", name: "均价线得失", hit: below, severity: below ? 2 : 1,
      detail: below
        ? `当前价 ${last.toFixed(2)} 已跌破真实 VWAP ${vwap.toFixed(2)}`
        : `当前价站稳真实 VWAP ${vwap.toFixed(2)} 上方`,
    });
  } else {
    signals.push({
      key: "ma", name: "均价线得失", hit: false, severity: 1,
      detail: "无真实 VWAP，不评估（不用价格平均数近似）",
    });
  }

  {
    let hit = false;
    let detail = "非交易时段或无分钟成交量，不评估带量杀跌";
    const nowHHMM = String(now.getHours()).padStart(2,"0") + String(now.getMinutes()).padStart(2,"0");
    const withVol = points.filter((p) => typeof p.vol === "number" && (p.vol as number) > 0);
    if (withVol.length >= 9 && changePct < 0 && points.slice(-3).every((p, i, a) => i === 0 || (p.price ?? Infinity) < (a[i-1].price ?? -Infinity))) {
      const recentVols = withVol.slice(-3).map((p) => p.vol as number);
      const baselineVols = withVol.slice(-9, -3).map((p) => p.vol as number);
      const recentAvg = recentVols.reduce((a,b)=>a+b,0) / recentVols.length;
      const baseAvg = baselineVols.length > 0
        ? baselineVols.reduce((a,b)=>a+b,0) / baselineVols.length : 0;
      const fullDayAvg = withVol.reduce((a,b)=>a+(b.vol as number),0) / withVol.length;
      const isHeavy = baseAvg > 0 ? recentAvg >= baseAvg * (1 + VOLUME_DRY_RATIO)
                                  : recentAvg >= fullDayAvg * (1 + VOLUME_DRY_RATIO);
      if (isHeavy) {
        hit = true;
        detail = `近期 3 根分钟量能较前段放大 ${((recentAvg / (baseAvg || fullDayAvg)) * 100 - 100).toFixed(0)}% 且价格下跌 ${changePct.toFixed(2)}%，带量杀跌`;
      } else {
        detail = `近期量能未见显著放大（近3均量 ${(recentAvg/100).toFixed(0)} 手 vs 基准 ${(baseAvg/100).toFixed(0)} 手），未构成带量杀跌`;
      }
    }
    signals.push({ key: "tail", name: "带量杀跌", hit, severity: hit ? 2 : 1, detail });
  }

  const severeHit = signals.filter((s) => s.hit && s.severity === 3).length;
  const midHit = signals.filter((s) => s.hit && s.severity === 2).length;
  const anyHit = signals.filter((s) => s.hit).length;

  let state: SellState = "hold";
  let stateLabel = "继续观察";
  let action = "维持观察，等待更明确的信号";

  if (severeHit >= 2 || (severeHit >= 1 && midHit >= 1)) {
    state = "force"; stateLabel = "强制卖出";
    action = "多重卖出信号共振，建议立即卖出（不等待反弹）";
  } else if (severeHit >= 1 || midHit >= 2) {
    state = "confirm"; stateLabel = "卖出确认";
    action = "卖出信号已确认，建议执行卖出";
  } else if (anyHit >= 1) {
    state = "near"; stateLabel = "接近卖点";
    action = "出现走弱迹象，做好卖出准备，跌破关键位立即执行";
  }

  return {
    last, high, drawdownPct, vwap, changePct,
    sourceTime: String(quote.time || ""), sourceDate: srcDate,
    stale: false, staleReason: "",
    state, stateLabel, reasons: signals.filter((s) => s.hit).map((s) => s.detail),
    signals, action,
  };
}

export const STATE_STYLE: Record<SellState, string> = {
  stale: "chip-neutral",
  hold: "chip-neutral",
  near: "chip-bull",
  confirm: "chip-bull",
  force: "chip-bull",
};
