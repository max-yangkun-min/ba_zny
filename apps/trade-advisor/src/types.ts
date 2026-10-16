
export interface Skill {
  id: string;
  name: string;
  description: string;
  prompt: string;
  is_default?: boolean;
  updatedAt: string;
}

export interface Recommendation {
  id: string;
  date: string;
  created_at: string;
  picks: string;
  market_snapshot?: string;
  action: string;
  summary?: string;
  raw?: string;
  skill_id?: string;
}

export interface ReviewResult {
  id: string;
  recommendation_id: string;
  symbol: string;
  name?: string;
  open_price?: number;
  prev_close?: number;
  gap_pct?: number;
  first_10min_pct?: number;

  window_high_pct?: number;
  at_end_pct?: number;
  window_hit: boolean;
  window_date?: string;
  hit: boolean;
  note?: string;
  reviewed_at: string;
}

export interface ReviewSuggestion {
  target: "skill" | "rules";
  title: string;
  description: string;
  diff?: string;
  skill_patch?: string;
}

export interface AutoReview {
  id: string;
  recommendation_id: string;
  date: string;
  report?: string;
  suggestions?: string;
  rules_patch?: string;
  updated_skill_prompt?: string;
  applied: boolean;
  applied_at?: string;
  stats?: string;
  created_at: string;
}

export interface WeeklyReport {
  id: string;
  date: string;
  created_at: string;
  week_range?: string;
  report?: string;
  dim_summary?: string;
  signal_stats?: string;
  top_candidates?: string;
  midterm_reports?: string;
  market?: string;
  summary?: string;
  raw?: string;
}

export interface Holding {
  id: string;
  code: string;
  name?: string;
  cost?: number;
  qty?: number;
  created_at: string;
  status?: string;
}

export interface StockQuote {
  symbol: string;
  name: string;
  code: string;
  last: number;
  prev_close: number;
  open: number;
  volume: number;
  turnover: number;
  high: number;
  low: number;
  change_pct: number;
  amount: number;
  time: string;
}

export type SellSignal =
  | "watch"
  | "approaching"
  | "sell"
  | "force_sell";

export interface SignalDetail {
  name: string;
  triggered: boolean;
  weight: number;
  desc: string;
}

export interface SellAnalysis {
  signal: SellSignal;
  pattern: string;
  open_type: string;
  open_pct: number;
  current_pct: number;
  high_pct: number;
  low_pct: number;
  reasons: string[];
  suggestion: string;
  urgency: "low" | "medium" | "high";
  top_score: number;
  downtrend_score: number;
  signals: SignalDetail[];
  raw_signal: SellSignal;
}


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
  data_source?: string;
  data_time?: string;
  score_snapshot?: {
    data_source?: string;
    data_time?: string;
    six_total: number | null;
    valid_dims: number;
    dims: Record<string, number | null>;
    gap_prob: number | null;
    contract_version: string;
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
