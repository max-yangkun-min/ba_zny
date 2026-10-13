import ModalShell from "../components/ModalShell";
// ============================================================
// 推荐复盘（参考稿 08/09 + A02/A03/A18 对齐，2026-10-07）
// ------------------------------------------------------------
// 字段对齐（后端真实返回）：hit / at_end / at_end_pct / window_high_pct / base_close / data_insufficient
//   · 旧字段 window_hit / window_close 已废弃（后端从未返回）
// 请求：必须带 date=推荐日；后端按推荐日的【下一个真实交易日】取 9:30-9:50 窗口
//   · 周末、节假日由后端交易日历顺延（非周末纯减法）
// 缓存键：win:{code}:{rec_date}（代码+日期，服务层实现；前端同码不同日不串数据）
// 命中口径（与策略文档 20261007 一致，文档 SHA 不变）：
//   窗口最高价较【推荐日最终收盘价】≥1% 且 9:50 时点 ≥ -1%
// 缺数据：缺最终收盘 / 缺历史分钟 / 缺 9:50 点 → "数据不足"，绝不补 0、绝不判命中
// 命名：T+1 收盘 → 9:50 窗口末价（标签对齐）
// 六维/总分：只读推荐当时保存的 gap_prob 与 six_dim；旧记录缺失显示"数据不足"，
//   绝不调用当前规则重算（buildRuleScores 不再用于复盘评分）。
// ============================================================

import { useEffect, useMemo, useState } from "react";
import { Header } from "../components/ui";
import { useAppData, verifyRecommendationWindows } from "../store";
import type { GapPick } from "../types";

interface Row {
  aiInterpretation?: string;
  id: string;
  date: string;
  createdAt: string;
  name: string;
  code: string;
  /** 推荐当时保存的总分（gap_prob）；旧记录缺失为 null → "数据不足" */
  scoreSaved: number | null;
  validDimsSaved: number | null;
  /** 推荐当时保存的六维分数；旧记录缺失为 null */
  sixDimSaved: Record<string, { score: number | null; hits: string[] }> | null;
  skillId?: string;
  reasons: string[];
  risks: string[];
  dataSource: string;
  dataTime: string;
}

/** 六维中文名 */
const DIM_LABEL: Record<string, string> = {
  tech: "技术面", chip: "筹码面", fund: "资金面",
  news: "消息面", sentiment: "情绪面", sector: "板块面",
};

export default function ReviewPage() {
  const { recommendations } = useAppData();
  const [winMap, setWinMap] = useState<Record<string, any>>({});
  const [detail, setDetail] = useState<Row | null>(null);
  const [verifying, setVerifying] = useState(false);
  const [retry, setRetry] = useState(0);
  const [windowError, setWindowError] = useState("");
  useEffect(() => { const visible = () => { if (!document.hidden) setRetry(n => n + 1); }; document.addEventListener("visibilitychange", visible); return () => document.removeEventListener("visibilitychange", visible); }, []);
  const [range, setRange] = useState<"20" | "50" | "all">("20");

  // 把推荐记录展平成行（同代码不同推荐日 = 不同行、不同缓存键）
  const rows: Row[] = useMemo(() => {
    const out: Row[] = [];
    const list = [...recommendations].sort((a, b) =>
      String(b.created_at || "").localeCompare(String(a.created_at || ""))
    );
    for (const rec of list) {
      let picks: GapPick[] = [];
      try {
        const v = typeof rec.picks === "string" ? JSON.parse(rec.picks) : rec.picks;
        if (Array.isArray(v)) picks = v;
      } catch { /* 旧记录JSON损坏时不构造虚假候选 */ }
      for (const p of picks) {
        if (!p?.code || p.code === "__EMPTY__") continue;
        // A20：冻结总分只读 score_snapshot.six_total（真实六维合计）。
        // gap_prob 是概率，不是总分，绝不拿它冒充；旧记录无快照 → 数据不足，不重算。
        const snap = p.score_snapshot;
        const scoreSaved = snap && typeof snap.six_total === "number" && isFinite(snap.six_total)
          ? Math.round(snap.six_total)
          : null;
        const validDimsSaved = snap && typeof snap.valid_dims === "number" ? snap.valid_dims : null;
        const sixDimSaved = snap?.dims
          ? Object.fromEntries(
              Object.entries(snap.dims).map(([k, v]) => [k, { score: v as number | null, hits: [] }])
            )
          : (p.six_dim && Object.keys(p.six_dim).length > 0 ? p.six_dim : null);
        out.push({
          id: `${rec.id}-${p.code}-${rec.date}`,
          date: rec.date,
          createdAt: rec.created_at,
          name: p.name || p.code,
          code: p.code,
          scoreSaved,
          validDimsSaved,
          dataSource: snap?.data_source || p.data_source || "数据不足",
          dataTime: snap?.data_time || p.data_time || "—",
          sixDimSaved,
          skillId: rec.skill_id,
          reasons: p.reasons ?? [],
          risks: p.risks ?? [],
          aiInterpretation: p.ai_interpretation,
        });
      }
    }
    return out;
  }, [recommendations]);

  const shown = useMemo(() => {
    if (range === "all") return rows;
    return rows.slice(0, parseInt(range));
  }, [rows, range]);

  // 按 代码+推荐日 去重请求（A03：缓存键=代码+日期；同代码不同推荐日分别请求）
  useEffect(() => {
    const keys = Array.from(new Set(shown.map((r) => `${r.code}|${r.date}`)));
    if (keys.length === 0) return;
    let cancelled = false;
    setVerifying(true); setWindowError("");
    (async () => {
      const map: Record<string, any> = {};
      let cursor = 0;
      await Promise.all(
        Array.from({length: Math.min(4, keys.length)}, async () => {
          while (!cancelled && cursor < keys.length) {
            const k = keys[cursor++];
            const [code, date] = k.split("|");
            try {
              const r = await fetch(`/api/gap-up/window?code=${encodeURIComponent(code)}&date=${encodeURIComponent(date)}`);
              if (!r.ok) throw new Error(`HTTP ${r.status}`);
              map[k] = await r.json();
            } catch { if (!cancelled) setWindowError("窗口行情读取失败，无法计算命中；请重试"); }
          }
        })
      );
      if (!cancelled) {
        setWinMap(map);
        setVerifying(false);
      }
    })();
    return () => { cancelled = true; };
  }, [shown, retry]);

  // 汇总指标：只统计有效窗口（data_insufficient 的样本不入统计，绝不补 0）
  const stats = useMemo(() => {
    let n = 0, up = 0, sumRet = 0, hitCnt = 0;
    for (const r of shown) {
      const w = winMap[`${r.code}|${r.date}`];
      if (!w || w.data_insufficient || w.error) continue;
      if (typeof w.window_high_pct !== "number") continue;
      n++;
      sumRet += w.window_high_pct;
      if (w.window_high_pct > 0) up++;
      if (w.hit === true) hitCnt++;
    }
    return {
      sample: shown.length,
      valid: n,
      upRatio: n > 0 ? (up / n) * 100 : null,
      avgRet: n > 0 ? sumRet / n : null,
      accuracy: n > 0 ? (hitCnt / n) * 100 : null,
    };
  }, [shown, winMap]);

  return (
    <div className="space-y-6">
      {windowError && <div role="alert" className="text-brand">{windowError}</div>}
      <button className="btn-line" disabled={verifying} onClick={() => setRetry(n => n + 1)}>{verifying ? "核验中…" : "重新核验窗口"}</button>
      <Header
        title="推荐复盘"
        sub="冻结当时判断，检验下一个真实交易日 9:30-9:50 窗口。"
        action={
          <select
            className="input !w-auto !text-xs"
            value={range}
            onChange={(e) => setRange(e.target.value as any)}
          >
            <option value="20">近 20 次</option>
            <option value="50">近 50 次</option>
            <option value="all">全部</option>
          </select>
        }
      />

      <div className="text-xs text-ink-500">
        <span className="text-brand mr-1">●</span>
        复盘记录来自每次分析自动落库 · 窗口=推荐日下一真实交易日 9:30-9:50 · 基准=推荐日最终收盘
        {verifying && <span className="text-ink-400 ml-2">· 正在核验窗口表现…</span>}
      </div>

      {/* 指标卡 */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-0 border border-line rounded-lg divide-x divide-line overflow-hidden bg-white">
        <Metric label="推荐样本" value={String(stats.sample)} sub={`有效窗口 ${stats.valid} 条`} />
        <Metric
          label="窗口上涨占比"
          value={stats.upRatio !== null ? `${stats.upRatio.toFixed(1)}%` : "数据不足"}
          sub="窗口最高价高于推荐日收盘"
          tone="bull"
        />
        <Metric
          label="窗口平均涨幅"
          value={stats.avgRet !== null ? `${stats.avgRet >= 0 ? "+" : ""}${stats.avgRet.toFixed(2)}%` : "数据不足"}
          sub="9:30-9:50 窗口最高 vs 推荐日收盘 · 未计费用"
          tone={stats.avgRet !== null && stats.avgRet >= 0 ? "bull" : "bear"}
        />
        <Metric
          label="窗口命中率"
          value={stats.accuracy !== null ? `${stats.accuracy.toFixed(0)}%` : "数据不足"}
          sub="冲高≥1% 且 9:50 不深跌"
        />
      </div>

      {/* 推荐表格 */}
      <div className="card">
        <div className="px-6 py-4 border-b border-line flex items-center justify-between">
          <h2 className="sec-title">最近一批推荐</h2>
          <span className="text-2xs text-ink-400">窗口 = 推荐日次一交易日 9:30-9:50</span>
        </div>

        {rows.length === 0 ? (
          <div className="px-6 py-14 text-center">
            <div className="text-sm text-ink-500">还没有复盘记录</div>
            <div className="text-2xs text-ink-400 mt-2">在「隔日上涨推荐」页运行推荐后会自动写入</div>
          </div>
        ) : (
          <table className="tbl mobile-stock-list">
            <thead>
              <tr>
                <th>股票</th>
                <th className="text-right">冻结分数</th>
                <th className="text-right">推荐日收盘</th>
                <th className="text-right">9:50 窗口末价</th>
                <th className="text-right">窗口最高涨幅</th>
                <th className="text-right">结果</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((r) => {
                const w = winMap[`${r.code}|${r.date}`];
                const winPct = w && !w.data_insufficient && typeof w.window_high_pct === "number"
                  ? w.window_high_pct : null;
                const endPrice = w && !w.data_insufficient && typeof w.at_end === "number"
                  ? w.at_end : null;
                const baseClose = w && typeof w.base_close === "number"
                  ? w.base_close : null;
                const insufficient = w?.data_insufficient === true || w?.error != null;
                return (
                  <tr key={r.id} className="cursor-pointer" tabIndex={0} aria-label={`查看${r.name}复盘归因`} onKeyDown={e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setDetail(r); } }} onClick={() => setDetail(r)}>
                    <td data-label="股票 / 推荐日">
                      <div className="text-sm font-medium text-ink-900">{r.name}</div>
                      <div className="text-2xs text-ink-400 mt-0.5">
                        {r.date} · {r.code}
                      </div>
                    </td>
                    <td data-label="冻结分数" className="text-right tabular-nums text-sm">
                      {r.scoreSaved !== null ? (
                        <>
                          {r.scoreSaved}
                          {r.validDimsSaved !== null && (
                            <span className="text-2xs text-ink-400 ml-1">{r.validDimsSaved}/6维</span>
                          )}
                        </>
                      ) : <span className="text-ink-400">数据不足</span>}
                    </td>
                    <td data-label="推荐日收盘" className="text-right tabular-nums text-sm text-ink-500">
                      {baseClose !== null ? baseClose.toFixed(2) : <span className="text-ink-400">—</span>}
                    </td>
                    <td data-label="9:50 窗口末价" className="text-right tabular-nums text-sm">
                      {endPrice !== null ? endPrice.toFixed(2) : <span className="text-ink-400">{w?.pending ? "待核验" : "数据不足"}</span>}
                    </td>
                    <td data-label="窗口最高涨幅" className={`text-right tabular-nums text-sm ${winPct !== null && winPct >= 0 ? "text-bull" : winPct !== null ? "text-bear" : ""}`}>
                      {winPct !== null ? `${winPct >= 0 ? "+" : ""}${winPct.toFixed(2)}%` : w?.pending ? "待核验" : "数据不足"}
                    </td>
                    <td data-label="核验结果" className="text-right">
                      {w?.pending ? (
                        <span className="text-xs text-ink-400" title={w.reason}>待窗口结束</span>
                      ) : w?.data_insufficient === true ? (
                        <span className="text-xs text-ink-400" title={w?.reason || ""}>数据不足 · 查看</span>
                      ) : w?.hit === true ? (
                        <span className="text-xs text-bull">窗口命中 · 查看</span>
                      ) : w?.hit === false ? (
                        <span className="text-xs text-ink-500">未命中 · 查看</span>
                      ) : (
                        <span className="text-xs text-ink-400">待核验 · 查看</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}

        <div className="px-6 py-4 border-t border-line flex items-center justify-between text-2xs text-ink-400">
          <span>冻结分数 = 推荐当时保存的六维合计（仅有效维度）· 旧记录无快照显示「数据不足」</span>
          <span>旧记录缺失显示「数据不足」，不重算</span>
          <span>{stats.valid > 0 ? "数据来自真实分钟行情" : "数据待核验"}</span>
        </div>
      </div>

      {/* 底部说明 */}
      <div className="grid md:grid-cols-2 gap-6">
        <div className="card px-6 py-5">
          <h3 className="text-base font-semibold text-ink-900 mb-4">复盘记录什么</h3>
          <Block title="原始证据与版本" desc="保留推荐日期、当时保存的六维分数与总分、数据来源及 Skill 版本，不用后续行情改写原推荐。" />
          <Block title="窗口与交易日" desc="按推荐日的下一个真实交易日取 9:30-9:50；周末与节假日自动顺延（交易日历来自真实日K）。" last />
        </div>
        <div className="card px-6 py-5">
          <h3 className="text-base font-semibold text-ink-900 mb-4">命中口径</h3>
          <Block title="严格口径" desc="窗口最高价较推荐日最终收盘 ≥1%，且 9:50 时点 ≥ -1%。两者同时满足才算窗口命中。" />
          <Block title="数据不足不判命中" desc="缺最终收盘、缺历史分钟或缺 9:50 点时显示「数据不足」；不补 0、不近似、不计入统计。" last />
        </div>
      </div>

      {detail && (
        <AttributionModal
          row={detail}
          win={winMap[`${detail.code}|${detail.date}`]}
          onClose={() => setDetail(null)}
        />
      )}
    </div>
  );
}

/* ---------------- 归因回放弹窗 ---------------- */
function AttributionModal({ row, win, onClose }: { row: Row; win: any; onClose: () => void }) {
  const insufficient = win?.data_insufficient === true || win?.error != null;
  const winPct = win && !win.data_insufficient && typeof win.window_high_pct === "number"
    ? win.window_high_pct : null;
  const hit = win && !win.data_insufficient ? win.hit : null;

  return (
    <ModalShell onClose={onClose} label="推荐归因" className="max-w-xl">
        <div className="px-6 py-4 border-b border-line flex items-center justify-between">
          <h3 className="text-base font-semibold text-ink-900">{row.name} · 样本归因</h3>
          <button aria-label="关闭对话框" className="text-ink-400 hover:text-ink-900" onClick={onClose}>✕</button>
        </div>

        <div className="px-6 py-5">
          <div className="bg-canvas-soft rounded px-4 py-3 text-xs text-ink-500 mb-5">
            推荐日 {row.date} · 冻结六维合计 {row.scoreSaved !== null ? `${row.scoreSaved}（${row.validDimsSaved ?? "?"}/6 维）` : "数据不足"} · Skill {row.skillId || "—"}
            {win?.next_trading_day && <> · 窗口日 {win.next_trading_day}（9:30-9:50）</>}
          </div>

          <p className="text-xs text-ink-500">推荐来源：{row.dataSource} · 源时间：{row.dataTime}；窗口来源：{win?.src || "数据不足"} · 源时间：{win?.source_time || "—"}</p>
          <Section title="推荐当时的六维分数（冻结值）">
            {row.sixDimSaved ? (
              <ul className="space-y-1.5">
                {Object.entries(row.sixDimSaved).map(([k, v]) => (
                  <li key={k}>
                    · {DIM_LABEL[k] || k}：{typeof v?.score === "number" ? v.score : "数据不足"} 分
                    {Array.isArray(v?.hits) && v.hits.length > 0 && (
                      <span className="text-ink-400">（{v.hits.slice(0, 2).join("；")}）</span>
                    )}
                  </li>
                ))}
              </ul>
            ) : (
              <span className="text-ink-400">数据不足（旧记录未保存六维分数，不重算）</span>
            )}
          </Section>

          {row.aiInterpretation && <Section title="AI 解读"><p className="text-xs whitespace-pre-wrap">{row.aiInterpretation}</p></Section>}
          <Section title="原判断">
            {row.reasons.length > 0 ? (
              <ul className="space-y-1.5">
                {row.reasons.slice(0, 5).map((r, i) => <li key={i}>· {r}</li>)}
              </ul>
            ) : (
              <span>当时依据六维评分给出推荐。</span>
            )}
          </Section>

          <Section title="窗口表现（下一真实交易日 9:30-9:50）">
            {win?.pending ? (
              <p className="text-sm text-ink-500">{win.reason}；窗口形成后再核验。</p>
            ) : insufficient ? (
              <span className="text-ink-400">
                数据不足{win?.reason ? `：${win.reason}` : ""}。不补 0、不判命中。
              </span>
            ) : winPct !== null ? (
              <span>
                窗口最高较推荐日收盘 {winPct >= 0 ? "+" : ""}{winPct.toFixed(2)}%，
                9:50 窗口末 {typeof win?.at_end === "number" ? win.at_end.toFixed(2) : "—"}
                （{typeof win?.at_end_pct === "number" ? `${win.at_end_pct >= 0 ? "+" : ""}${win.at_end_pct.toFixed(2)}%` : "—"}），
                {hit === true ? "达到命中口径（冲高≥1% 且 9:50 不深跌）。" : "未达到命中口径。"}
              </span>
            ) : (
              <span className="text-ink-400">数据不足。</span>
            )}
          </Section>

          <Section title="改进候选" last>
            {row.risks.length > 0 ? (
              <ul className="space-y-1.5">
                {row.risks.slice(0, 3).map((r, i) => <li key={i}>· {r}</li>)}
              </ul>
            ) : (
              <span>补充窗口失效检查，并在独立时间段验证，避免根据单次结果追调参数。</span>
            )}
          </Section>
        </div>

        <div className="px-6 py-4 border-t border-line text-right">
          <button className="btn-line !text-xs" onClick={onClose}>关闭</button>
        </div>
    </ModalShell>
  );
}

function Section({ title, children, last }: { title: string; children: React.ReactNode; last?: boolean }) {
  return (
    <div className={`dataClient-5 ${last ? "" : "mb-5 border-b border-line"}`}>
      <div className="text-sm font-medium text-ink-900 mb-2">{title}</div>
      <div className="text-xs text-ink-500 leading-relaxed">{children}</div>
    </div>
  );
}

function Block({ title, desc, last }: { title: string; desc: string; last?: boolean }) {
  return (
    <div className={last ? "" : "dataClient-4 mb-4 border-b border-line"}>
      <div className="text-sm text-ink-900 mb-1.5">{title}</div>
      <div className="text-xs text-ink-500 leading-relaxed">{desc}</div>
    </div>
  );
}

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
