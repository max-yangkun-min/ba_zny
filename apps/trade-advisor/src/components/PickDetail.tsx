// ============================================================
// 推荐依据面板（A10/A11/A20 对齐，2026-10-07）
// ------------------------------------------------------------
// 评分契约（只改展示，不改选股逻辑/权重/窗口/命中规则）：
//  · 六维 = 技术面/筹码面/资金面/消息面/情绪面/板块面（与策略文档 20261007 六维一致）
//  · 维度缺数据 → 显示「数据不足」，不计分、不兌底、不猜测
//  · 总分只基于有效维度，并注明「基于 N/6 个有效维度」
//  · 删除旧五项固定模板（SCORE_RULES）与关键词兌底（has("板块")?18:12 等）、
//    风险缺失给满分（risk: 10-...）的旧逻辑——全部不再存在
//  · gap_prob 是【规则引擎估计概率】，不是总分；显示时统一标注
//    「规则估计，未经回测校准」
// ============================================================

import type { GapPick } from "../types";

/** 六维契约（与策略文档六维一致；Skill 库等引用同一份） */
export const SIX_DIM_CONTRACT: Array<{ key: string; name: string; desc: string }> = [
  { key: "tech",      name: "技术面", desc: "趋势与价格结构（均线、位置、形态）。" },
  { key: "chip",      name: "筹码面", desc: "筹码分布与套牢/获利结构。" },
  { key: "fund",      name: "资金面", desc: "主力/大单资金流入流出与量能配合。" },
  { key: "news",      name: "消息面", desc: "消息/公告/事件的利空利空核查。" },
  { key: "sentiment", name: "情绪面", desc: "大盘情绪、涨停家数与市场温度。" },
  { key: "sector",    name: "板块面", desc: "所属板块强度、资金同步与轮动位置。" },
];

/** 从六维数据取单维分数；缺数据返回 null（不计分，显示数据不足） */
function dimScore(pick: GapPick, key: string): { score: number | null; hits: string[] } {
  const d = (pick.six_dim ?? {})[key];
  if (!d || typeof d.score !== "number" || !isFinite(d.score)) {
    return { score: null, hits: [] };
  }
  return { score: d.score, hits: Array.isArray(d.hits) ? d.hits : [] };
}

export interface DimRow {
  key: string;
  name: string;
  desc: string;
  score: number | null;
  hits: string[];
}

/** 六维行（全部维度都返回；缺数据的 score=null） */
export function buildSixDimRows(pick: GapPick): { rows: DimRow[]; validCount: number; total: number | null } {
  const rows = SIX_DIM_CONTRACT.map((c) => {
    const { score, hits } = dimScore(pick, c.key);
    return { ...c, desc: pick.six_dim?.[c.key]?.reason || pick.six_dim_reasons?.[c.key] || c.desc, score, hits };
  });
  const scored = rows.filter((r) => r.score !== null);
  return {
    rows,
    validCount: scored.length,
    total: scored.length > 0 ? scored.reduce((s, r) => s + (r.score as number), 0) : null,
  };
}

/** 兼容旧调用点（Skills.tsx 引用 SIX_DIM 契约名）；语义=六维契约 */
export const SCORE_RULES = SIX_DIM_CONTRACT;

/** A20：生成评分冻结快照（分析保存时调用一次；复盘只读，不重算） */
export function buildScoreSnapshot(pick: GapPick): NonNullable<GapPick["score_snapshot"]> {
  const dims: Record<string, number | null> = {};
  let valid = 0;
  let total: number | null = null;
  for (const c of SIX_DIM_CONTRACT) {
    const { score } = dimScore(pick, c.key);
    dims[c.key] = score;
    if (score !== null) { valid++; total = (total ?? 0) + score; }
  }
  return {
    six_total: valid > 0 ? total : null,
    valid_dims: valid,
    dims,
    gap_prob: typeof pick.gap_prob === "number" && isFinite(pick.gap_prob) ? pick.gap_prob : null,
    contract_version: "six-dim@20261007",
    frozen_at: new Date().toISOString(),
    data_source: pick.data_source,
    data_time: pick.data_time,
  };
}

/** 推荐依据面板 */
export default function PickDetail({ pick, onAskAI }: { pick: GapPick | null; onAskAI?: () => void }) {
  if (!pick) {
    return (
      <div className="card p-6">
        <div className="text-sm text-ink-400 text-center py-10">点击左侧候选股票查看推荐依据</div>
      </div>
    );
  }

  const { rows, validCount, total } = buildSixDimRows(pick);
  const prob = typeof pick.gap_prob === "number" && isFinite(pick.gap_prob) ? pick.gap_prob : null;

  return (
    <div className="card">
      {/* 头部 */}
      <div className="px-6 py-4 border-b border-line flex items-center justify-between">
        <h2 className="sec-title">推荐依据</h2>
        <span className="text-2xs text-ink-400 border border-line rounded px-2 py-0.5">
          六维评分
        </span>
      </div>

      {/* 股票 + 概率（A20：概率标注口径，绝不冒充总分） */}
      <div className="px-6 py-5 border-b border-line flex items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="text-xl font-semibold text-ink-900">{pick.name}</div>
          <div className="text-xs text-ink-400 mt-1.5">
            {pick.code} · {pick.sector || "—"}
          </div>
        </div>
        <div className="text-right shrink-0">
          <div className="text-4xl font-semibold text-ink-900 tabular-nums leading-none">
            {prob !== null ? `${Math.round(prob)}` : "—"}
          </div>
          <div className="text-2xs text-ink-400 mt-1">规则估计概率（%）</div>
          <div className="text-2xs text-ink-400">未经回测校准</div>
        </div>
      </div>

      <div className="px-6 py-3 text-xs text-ink-500">数据来源：{pick.data_source || "数据不足"} · 源时间：{pick.data_time || "—"}
        {(pick.membership_sources || []).map((m, i) => <div key={i}>成分来源：{m.source}{m.coverage_note ? `；${m.coverage_note}` : ""} · 名单源时间：{m.source_time || "未提供"}（采集时间：{m.checked_at ? new Date(m.checked_at * 1000).toLocaleString("zh-CN") : "—"}）</div>)}
      </div>
      {/* 六维逐条展示（A10/A11：缺失=数据不足不计分） */}
      <div className="divide-y divide-line">
        {rows.map((r, i) => (
          <div key={r.key} className="px-6 py-4">
            <div className="flex items-center justify-between gap-3 mb-1.5">
              <div className="text-sm text-ink-900">
                <span className="text-ink-400 mr-2 tabular-nums">
                  {String(i + 1).padStart(2, "0")}
                </span>
                {r.name}
              </div>
              <div className="text-sm tabular-nums shrink-0">
                {r.score !== null ? (
                  <span className="text-ink-900 font-medium">{r.score}</span>
                ) : (
                  <span className="text-ink-400">数据不足</span>
                )}
              </div>
            </div>
            {r.score !== null && (
              <div className="h-0.5 bg-ink-100 rounded overflow-hidden mb-2">
                <div
                  className="h-full bg-brand"
                  style={{ width: `${Math.max(0, Math.min(100, r.score))}%` }}
                />
              </div>
            )}
            <div className="text-xs text-ink-500 leading-relaxed">{r.desc}</div>
            <div className="text-2xs text-ink-400 mt-1">来源：{pick.six_dim?.[r.key]?.source || "数据不足"} · 源时间：{pick.six_dim?.[r.key]?.source_time || "未提供/未知"}</div>
            {r.score !== null && r.hits.length > 0 && (
              <div className="text-2xs text-ink-400 mt-1.5 leading-relaxed">
                依据：{r.hits.slice(0, 2).join("；")}
              </div>
            )}
          </div>
        ))}
      </div>

      {/* 总分（A10：只基于有效维度，注明数量） */}
      <div className="px-6 py-4 bg-brand-soft border-t border-line">
        {total !== null ? (
          <div className="text-xs text-bull leading-relaxed">
            <b>六维合计 {total}</b>（基于 {validCount}/6 个有效维度
            {validCount < 6 && <>；{6 - validCount} 个维度数据不足未计分</>}）。
            合计仅反映已计入维度之和，不补 0、不兌底。
          </div>
        ) : (
          <div className="text-xs text-ink-500 leading-relaxed">
            <b>数据不足：</b>六维均无有效分数，不输出合计，不重算。
          </div>
        )}
        {risksOf(pick).length > 0 && (
          <div className="text-xs text-bull leading-relaxed mt-2">
            <b>风险提示：</b>{risksOf(pick).slice(0, 2).join("；")}
          </div>
        )}
      </div>

      <div className="px-6 py-4 border-t border-line">
        <div className="text-2xs text-ink-400 mb-3">
          概率为规则引擎估计，未经回测校准 · 六维与策略文档 20261007 契约一致
        </div>
        <button className="btn-line w-full !text-xs" onClick={onAskAI}>
          ✦ 让 AI 解释这次选择
        </button>
      </div>
    </div>
  );
}

function risksOf(pick: GapPick): string[] {
  return Array.isArray(pick.risks) ? pick.risks : [];
}
