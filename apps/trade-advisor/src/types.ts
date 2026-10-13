// 共享类型（次日窗口上涨推荐系统）

export interface Skill {
  id: string;           // 文件名（不含扩展名）
  name: string;         // 显示名
  description: string;
  prompt: string;       // 提示词正文
  is_default?: boolean; // 是否为默认分析 Skill
  updatedAt: string;
}

// ---- 次日窗口上涨推荐系统 ----
export interface Recommendation {
  id: string;
  date: string;          // 推荐日期 YYYY-MM-DD
  created_at: string;    // 创建时间
  picks: string;         // JSON: GapPick[]
  market_snapshot?: string; // JSON: 当时大盘快照
  action: string;        // BUY / 空仓
  summary?: string;
  raw?: string;          // AI 原始输出
  skill_id?: string;
}

export interface ReviewResult {
  id: string;
  recommendation_id: string;
  symbol: string;
  name?: string;
  open_price?: number;
  prev_close?: number;
  gap_pct?: number;        // 次日开盘溢价 %（保留：开盘瞬间表现，供对比）
  first_10min_pct?: number; // 开盘10分钟涨跌幅（保留）
  // ---- 2026-08-24 新口径：9:30-9:50 窗口走势（命中判定改为窗口口径） ----
  window_high_pct?: number; // 窗口内最高价较昨收冲高 %
  at_end_pct?: number;      // 窗口末时点（9:50）较昨收幅度 %
  window_hit: boolean;      // 是否命中（冲高≥1% 且 9:50 不深跌）
  window_date?: string;     // 窗口数据对应日期（复盘回看日）
  hit: boolean;             // 是否命中预期（新口径=window_hit）
  note?: string;
  reviewed_at: string;
}

// ---- 自动复盘（找差异原因 + 改进建议） ----
export interface ReviewSuggestion {
  target: "skill" | "rules";   // 作用对象：Skill 提示词 / 规则引擎参数
  title: string;                 // 改进项标题
  description: string;           // 说明（为什么这么改）
  diff?: string;                 // 改动描述（人类可读）
  skill_patch?: string;          // target=skill：要新增/修改的提示词片段
}

export interface AutoReview {
  id: string;
  recommendation_id: string;     // 关联的推荐记录
  date: string;                  // 推荐日期
  report?: string;               // AI 复盘报告（markdown）
  suggestions?: string;          // JSON: ReviewSuggestion[]
  rules_patch?: string;          // JSON: 规则引擎参数补丁（汇总）
  updated_skill_prompt?: string; // 改进后的 Skill 提示词全文（覆盖注入）
  applied: boolean;              // 是否已一键应用改进
  applied_at?: string;
  stats?: string;                // JSON: 复盘统计
  created_at: string;
}

// ---- 2026-08-24 重构：周度总结分析（每周六自动） ----
export interface WeeklyReport {
  id: string;
  date: string;                  // 报告日期（周六）
  created_at: string;
  week_range?: string;           // 覆盖的交易日区间（如 2026-08-18 ~ 2026-08-22）
  report?: string;               // AI 生成的周度总结报告（markdown）
  dim_summary?: string;          // JSON: 六维平均分画像
  signal_stats?: string;         // JSON: 信号胜率表
  top_candidates?: string;       // JSON: 概率最高候选
  midterm_reports?: string;      // JSON: 近两周中报/半年报专项消息快照
  market?: string;               // JSON: 大盘环境
  summary?: string;
  raw?: string;                  // 原始抓取数据快照
}

// ---- 2026-09-09 持仓监控（尾盘买入→次日实时卖点判断） ----
export interface Holding {
  id: string;
  code: string;          // 股票代码（6位）
  name?: string;         // 股票名称（录入时自动搜索填充）
  cost?: number;         // A09：成本价（应用数据库 无损新增字段；旧记录可能缺）
  qty?: number;          // A09：持仓数量（同上）
  created_at: string;    // 录入时间
  status?: string;       // active / sold / archived
}

// 实时行情快照（后端 /api/gap-up/quotes 返回）
export interface StockQuote {
  symbol: string;
  name: string;
  code: string;
  last: number;          // 最新价
  prev_close: number;    // 昨收
  open: number;          // 今开
  volume: number;        // 成交量（股）
  turnover: number;      // 换手率%
  high: number;          // 最高
  low: number;           // 最低
  change_pct: number;    // 涨跌幅%
  amount: number;        // 成交额（元）
  time: string;          // 行情时间
}

// 卖点信号状态
export type SellSignal =
  | "watch"           // 继续观察
  | "approaching"      // 接近卖点
  | "sell"             // 卖出确认
  | "force_sell";      // 强制卖出

// 多维信号单项
export interface SignalDetail {
  name: string;          // 信号名称
  triggered: boolean;    // 是否触发
  weight: number;        // 权重分
  desc: string;           // 信号描述
}

// 卖点判断结果
export interface SellAnalysis {
  signal: SellSignal;
  pattern: string;       // 走势类型：高开高走/高开低走/低开高走/低开低走/未开盘
  open_type: string;     // 高开/低开/平开
  open_pct: number;      // 开盘涨幅%
  current_pct: number;   // 当前涨幅%
  high_pct: number;      // 最高涨幅%
  low_pct: number;       // 最低涨幅%
  reasons: string[];     // 触发原因列表
  suggestion: string;    // 操作建议
  urgency: "low" | "medium" | "high";
  // ---- 多维信号评分 ----
  top_score: number;           // 高点评分 (0-100)，≥60 接近高点
  downtrend_score: number;     // 下行趋势评分 (0-100)，≥50 下行趋势确认
  signals: SignalDetail[];     // 各维度信号明细
  raw_signal: SellSignal;      // 原始硬规则信号（不含多维修正）
}

// ============================================================
// 推荐分析类型（2026-10-07 从 Recommend.tsx 提到此处，供多组件共用）
// ============================================================

export interface GapPick {
  ai_interpretation?: string;
  code: string; name: string; sector: string;
  gap_prob: number; expected_gap: string;
  last_price?: number | null; change_pct?: number | null;
  reasons: string[]; risks: string[];
  action?: string;
  is_degraded?: boolean;
  score_relaxed?: boolean;
  same_day_surge_degraded?: boolean;
  sector_confirmation?: {
    available?: boolean; confirmed?: boolean;
    top5_avg_pct?: number | null; core_avg_pct?: number | null;
    limit_up_count?: number; fund_sync_ratio?: number | null;
  };
  main_intent?: string;
  news_lifecycle?: string;
  six_dim?: Record<string, { score: number | null; hits: string[]; reason?: string; source?: string | null; source_time?: string | null }>;
  six_dim_reasons?: Record<string, string>;
  selected_sectors?: string[];
  membership_sources?: Array<{ source: string; source_time?: string | null; checked_at?: number; approximate?: boolean; complete?: boolean; coverage_note?: string }>;
  /** A20（2026-10-07）保存契约：分析时冻结的评分快照（复盘只读此字段，不重算） */
  data_source?: string;
  data_time?: string;
  score_snapshot?: {
    data_source?: string;
    data_time?: string;
    /** 六维有效分之和（仅有效维度，缺数据维度不计入） */
    six_total: number | null;
    /** 有效维度数（0-6） */
    valid_dims: number;
    /** 各维冻结分（缺数据维度值为 null） */
    dims: Record<string, number | null>;
    /** 规则引擎估计概率（gap_prob 原值；它是概率，不是总分，展示时须标注口径） */
    gap_prob: number | null;
    /** 快照契约版本（非策略版本） */
    contract_version: string;
    /** 冻结时间（分析完成时刻） */
    frozen_at: string;
  };
  six_dim_structure?: {
    trend?: number; own?: number; catalyst?: number;
    relation?: "resonance" | "trend_led_divergence" | "own_led_divergence" | "weak_both" | "neutral";
    gap?: number; adj?: number; structure_score?: number;
    exposure?: { duration?: number; valuation?: number; funding?: number };
    hits?: string[];
  };
}

export interface GapResult {
  ai_interpretation?: string; recommendation_id?: string;
  interpretation_status?: string; interpretation_note?: string;
  date?: string; time?: string;
  market_trend?: { level?: string; basis?: string };
  market_temp?: { level?: string; limit_up_count?: number; max_boards?: number };
  market_regime?: string;
  market_regime_desc?: string;
  action?: string;
  picks?: GapPick[];
  avoid_list?: string[];
  summary?: string;
  overnight_risk?: {
    level?: "HIGH" | "MEDIUM" | "LOW" | "UNKNOWN";
    warning?: string;
    events?: Array<{ title?: string; source?: string; time?: string; pending?: boolean; importance?: string }>;
    sources?: Array<{ name?: string; available?: boolean; count?: number }>;
  };
  raw?: string;
}
