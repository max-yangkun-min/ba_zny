// 全局应用数据（Skill / 推荐记录 / 复盘结果）
// Skill 的正文落 应用数据库 的 file 字段（等同文件存储），其它元数据用文本字段

import { useEffect, useState } from "react";
import { dataClient } from "./data-client";
import type { Skill, Recommendation, ReviewResult, AutoReview, Holding } from "./types";
import { SKILL_STOCK_GAP_UP, isGapUpCompatibleSkill } from "./agent/skills";

export interface AppDataState {
  skills: Skill[];
  recommendations: Recommendation[];
  reviewResults: ReviewResult[];
  autoReviews: AutoReview[];
  loading: boolean;
  error: string | null;
}

const empty: AppDataState = {
  skills: [],
  recommendations: [],
  reviewResults: [],
  autoReviews: [],
  loading: true,
  error: null,
};

// 简易内存缓存 + 订阅刷新
let state: AppDataState = empty;
const subs = new Set<() => void>();
function emit() { subs.forEach((fn) => fn()); }

async function loadAll() {
  state = { ...state, loading: true, error: null };
  emit();
  try {
    const [skills, recommendations, reviewResults, autoReviews] = await Promise.all([
      dataClient.collection("skills").getFullList<{ id: string; name: string; description: string; file?: string; file_markdown?: string; is_default?: boolean; updatedAt?: string; updated: string }>(),
      dataClient.collection("recommendations").getFullList<Recommendation>({ perPage: 50, sort: "-created_at" }),
      dataClient.collection("review_results").getFullList<ReviewResult>({ perPage: 100, sort: "-reviewed_at" }),
      dataClient.collection("auto_reviews").getFullList<AutoReview>({ perPage: 50, sort: "-created_at" }).catch(() => [] as AutoReview[]),
    ]);
    const skillsNorm: Skill[] = skills.map((s) => ({
      id: s.id,
      name: s.name,
      description: s.description,
      prompt: s.file_markdown ?? "",
      is_default: !!s.is_default,
      updatedAt: s.updated ?? s.updatedAt ?? new Date().toISOString(),
    }));
    state = { skills: skillsNorm, recommendations, reviewResults, autoReviews, loading: false, error: null };
    emit();   // 先渲染：数据已就绪，不等待后续的默认 Skill 创建/命中回写
    // A01（2026-10-07）：仅当库中不存在默认 Skill 时才会创建（已存在绝不写入），
    // 创建成功内部 reload 一次（一次性、收敛），页面加载不再有自动覆盖与循环刷新。
    await ensureDefaultGapUpSkill(skillsNorm);
    // 追加第1轮（监工纠偏）：loadAll 改为【加载只读】——不再自动 verifyRecommendationWindows
    // 写库/reload；命中核验只在复盘页显式刷新/明确操作时触发，且不改推荐原快照。
  } catch (e: any) {
    console.error("[store] loadAll failed:", e);
    state = { ...state, loading: false, error: e?.message || String(e) };
  }
  // 防御：无论前面发生了什么，退出前必须落到 loading=false，否则页面会卡空数据
  if (state.loading) state = { ...state, loading: false };
  emit();
}

let _loadingInFlight = false;

/** 触发一次加载（若未在加载中）；用于 useAppData 首次挂载 */
function ensureLoad() {
  if (_loadingInFlight) return;
  _loadingInFlight = true;
  loadAll().finally(() => { _loadingInFlight = false; });
}

export function useAppData() {
  const [, setTick] = useState(0);
  useEffect(() => {
    const fn = () => setTick((t) => t + 1);
    subs.add(fn);
    // 首次挂载或尚未拉到数据时触发加载（带 in-flight 防重）
    if (state.recommendations.length === 0 && state.skills.length === 0) ensureLoad();
    return () => { subs.delete(fn); };
  }, []);
  return state;
}

// 同步读取器（用于非 React 上下文，例如 Blade Agent getContext）
export function getAppData(): AppDataState {
  return state;
}

export async function reload() {
  if (_loadingInFlight) return;   // 防重入：加载中忽略重复请求
  _loadingInFlight = true;
  try { await loadAll(); } finally { _loadingInFlight = false; }
}

// 默认 Skill 自动落库：首次运行时把当前分析方法（stock-gap-up）写入 Skill 库并标记 is_default=true
// 之后用户可在 Skill 库中编辑它；若已有同名 Skill 但未标记默认，则补标默认（仅当没有其他默认时）
// 注意：loadAll 可能被多次触发（React StrictMode / 多组件订阅），必须防重——用模块级 Promise 串行化，
// 避免并发时重复创建同名 Skill。
let _ensureDefaultPromise: Promise<void> | null = null;

// A01（2026-10-07）修复 Skill 自动覆盖：
// 原理：loadAll 里 skillsNorm 已把库字段归一化为 prompt（prompt: s.file_markdown ?? ""），
// 旧代码却在同步比较时读 existing.file_markdown（归一化对象上不存在，恒为 undefined），
// 导致每次加载都判定"内容不一致"→ 覆盖数据库默认 Skill → 触发 reload → 循环。
// 契约（本函数必须遵守）：
//  ① 只有数据库中【不存在】name=stock-gap-up 的记录时才创建（用内置常量）；
//  ② 已存在 → 绝不做任何数据库写入（保护用户编辑），直接返回；
//  ③ 页面加载路径不再自动更新数据库、不再触发 reload。
async function ensureDefaultGapUpSkill(skillsNorm: Skill[]) {
  if (dataClient.authStore.record?.role !== "admin") return;
  // 已存在同名记录：什么都不写（包括不补标 is_default、不同步提示词）。
  if (skillsNorm.some((s) => s.name === "stock-gap-up" || s.is_default)) {
    return;
  }
  if (_ensureDefaultPromise) return _ensureDefaultPromise;
  _ensureDefaultPromise = (async () => {
    try {
      // 再次从 数据库 精确查重（防止其他入口已创建）
      const dup = await dataClient.collection("skills").getFullList<{ id: string }>({ filter: `name = "stock-gap-up"` }).catch(() => [] as any[]);
      if (dup.length > 0) return;
      const file = new File([SKILL_STOCK_GAP_UP.prompt], "stock-gap-up.md", { type: "text/markdown" });
      const created = await dataClient.collection("skills").create({
        name: "stock-gap-up",
        description: SKILL_STOCK_GAP_UP.description,
        file,
        file_markdown: SKILL_STOCK_GAP_UP.prompt,
        is_default: true,
      });
      state = {...state, skills: [...state.skills, {id: created.id, name: created.name, description: created.description, prompt: created.file_markdown, is_default: true, updatedAt: created.updated}]};
      emit();
    } catch (e) {
      console.error("[store] ensureDefaultGapUpSkill failed:", e);
    } finally {
      _ensureDefaultPromise = null;
    }
  })();
  return _ensureDefaultPromise;
}

// ============ P1（2026-09-13 v74）推荐命中标签回写 ============
// 为什么需要：推荐记录里原本只有推荐依据（gap_prob/six_dim/reasons），没有次日实际表现，
// 导致复盘/概率校准缺少对照标签（"85%概率的票实际命中率多少"无从统计，历史 203 条推荐全浪费）。
// 做法：把有 picks 且尚未校验（或校验日已过）的推荐记录提交后端算 9:30-9:50 窗口结果，
// 再把标签写回 recommendations.picks（window_hit/window_high_pct/at_end_pct/verified_date）。
// 幂等：已带有 verified_date 且与本次校验日相同的记录会跳过，不重复回写。
const LS_VERIFIED_KEY = "gap-up.verifiedRecs";

function loadVerified(): Record<string, string> {
  try {
    const v = localStorage.getItem(LS_VERIFIED_KEY);
    const o = v ? JSON.parse(v) : {};
    return o && typeof o === "object" ? o : {};
  } catch { return {}; }
}
function saveVerified(m: Record<string, string>) {
  try { localStorage.setItem(LS_VERIFIED_KEY, JSON.stringify(m)); } catch { /* ignore */ }
}

/** 返回本次实际回写的推荐数（0 表示无需校验/全部已校验）。 */
export async function verifyRecommendationWindows(
  recommendations: Recommendation[], date?: string,
): Promise<{ verified: number; stats: any | null }> {
  const today = date || new Date().toISOString().slice(0, 10);
  const done = loadVerified();
  // 只校验「推荐日 < 今天」且有 picks 的记录
  const pending = recommendations.filter((r: any) => {
    const d = String(r.date || "").slice(0, 10);
    const picks = (r as any).picks;
    const hasPicks = Array.isArray(picks) ? picks.some((p: any) => p && p.code) : false;
    if (!d || d >= today || !hasPicks) return false;
    return done[r.id] !== today;
  });
  if (pending.length === 0) return { verified: 0, stats: null };
  try {
    const resp = await fetch("/api/gap-up/verify-windows", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        items: pending.map((r: any) => ({ id: r.id, date: r.date, picks: r.picks })),
      }),
    }).then((x) => x.json());
    if (resp?.error) throw new Error(resp.error);
    const results: any[] = resp?.results || [];
    let n = 0;
    for (const res of results) {
      const rec: any = recommendations.find((r: any) => r.id === res.id);
      if (!rec) continue;
      const tagByCode = new Map<string, any>();
      (res.picks || []).forEach((p: any) => { if (p?.code && p.verified) tagByCode.set(String(p.code), p); });
      if (tagByCode.size === 0) continue;   // 全部未校验（无窗口数据）→ 本次不标记已校验，下次再试
      const newPicks = (Array.isArray(rec.picks) ? rec.picks : []).map((p: any) => {
        const tag = tagByCode.get(String(p?.code || ""));
        if (!tag) return p;
        return {
          ...p,
          window_hit: tag.window_hit,
          window_high_pct: tag.window_high_pct,
          at_end_pct: tag.at_end_pct,
          open_pct: tag.open_pct,
          verified_date: tag.window_date,
        };
      });
      await dataClient.collection("recommendations").update(res.id, { picks: newPicks });
      done[res.id] = today;
      n += 1;
    }
    saveVerified(done);
    console.log(`[store] 命中标签回写：${n}/${pending.length} 条推荐`, resp?.stats);
    return { verified: n, stats: resp?.stats || null };
  } catch (e) {
    console.error("[store] verifyRecommendationWindows failed:", e);
    return { verified: 0, stats: null };
  }
}

// 获取默认分析 Skill（无默认时回退到 stock-gap-up）
export function getDefaultSkill(skills: Skill[]): Skill | null {
  return (
    skills.find((s) => s.is_default)
    ?? skills.find((s) => s.name === "stock-gap-up")
    ?? null
  );
}

// 获取推荐页可选的 Skill：与「次日窗口上涨推荐」数据格式兼容的 Skill（含默认）
// 按 name 去重（保留第一条），防御 数据库 中同名重复记录
export function getCompatibleSkills(skills: Skill[]): Skill[] {
  const seen = new Set<string>();
  return skills.filter((s) => {
    if (!isGapUpCompatibleSkill(s.name, s.description)) return false;
    if (seen.has(s.name)) return false;
    seen.add(s.name);
    return true;
  });
}

// ---- Skills ----
export async function createSkill(input: { name: string; description: string; prompt: string }) {
  // file 字段必须有真实 File 对象；不能空字符串
  const file = new File([input.prompt], `${slug(input.name)}.md`, { type: "text/markdown" });
  await dataClient.collection("skills").create({
    name: input.name,
    description: input.description,
    file,
    file_markdown: input.prompt,
  });
  await reload();
}
export async function updateSkill(id: string, patch: { name?: string; description?: string; prompt?: string }) {
  const body: Record<string, unknown> = {};
  if (patch.name !== undefined) body.name = patch.name;
  if (patch.description !== undefined) body.description = patch.description;
  if (patch.prompt !== undefined) {
    body.file = new File([patch.prompt], `skill-${id}.md`, { type: "text/markdown" });
    body.file_markdown = patch.prompt;
  }
  await dataClient.collection("skills").update(id, body);
  await reload();
}
export async function deleteSkill(id: string) {
  await dataClient.collection("skills").delete(id);
  await reload();
}

function slug(s: string) {
  return s.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "skill";
}

// 把某个 Skill 设为默认分析 Skill（当前分析方法）：先清除其他默认标记，再标记它
export async function setDefaultSkill(id: string) {
  try {
    const list = await dataClient.collection("skills").getFullList<{ id: string; is_default?: boolean }>();
    await Promise.all(
      list
        .filter((s) => s.is_default && s.id !== id)
        .map((s) => dataClient.collection("skills").update(s.id, { is_default: false }))
    );
    await dataClient.collection("skills").update(id, { is_default: true });
    await reload();
  } catch (e) {
    console.error("[store] setDefaultSkill failed:", e);
    throw e;
  }
}

// ---- 次日窗口上涨推荐（Recommendations）----
export async function createRecommendation(input: {
  date: string; created_at: string; picks: string; market_snapshot?: string;
  action: string; summary?: string; raw?: string; skill_id?: string;
}) {
  const rec = await dataClient.collection("recommendations").create(input);
  await reload();
  return rec;
}
export async function deleteRecommendation(id: string) {
  await dataClient.collection("recommendations").delete(id);
  await reload();
}

// 追加写入复盘推荐记录（“添加到复盘信息” / 分析完成后自动追加）
// 语义：每次分析都形成一条独立历史记录；历史推荐及其已录入复盘不删除。
// 复盘页负责把最新一条展示为详细工作区，旧记录默认压缩为时间线摘要，展开后仍可查看和补录。
// 空仓（action=空仓）也允许写入，复盘页保留这次分析结论。
export async function saveToReview(input: {
  date: string; created_at: string; picks: string; market_snapshot?: string;
  action: string; summary?: string; raw?: string; skill_id?: string;
}): Promise<{ created: any; replaced: string[] }> {
  // 空仓时 picks 传占位条目，避免 数据库 required json 字段空数组校验（历史踩坑：空数组报 blank）。
  // 展示层会把该占位条目识别为空仓，不会渲染成一张股票卡片。
  let picksNorm = input.picks;
  try {
    const arr = JSON.parse(picksNorm);
    if (Array.isArray(arr) && arr.length === 0) picksNorm = JSON.stringify([{ code: "", name: "（空仓）", note: "空仓" }]);
  } catch { /* 保持原值 */ }
  const rec = await dataClient.collection("recommendations").create({ ...input, summary: input.summary ? Array.from(input.summary).slice(0, 5000).join("") : input.summary, picks: picksNorm });
  await reload();
  return { created: rec, replaced: [] };
}

// ---- 复盘（ReviewResults）----
export async function createReviewResult(input: {
  recommendation_id: string; symbol: string; name?: string;
  open_price?: number; prev_close?: number; gap_pct?: number;
  first_10min_pct?: number;
  window_high_pct?: number; at_end_pct?: number; window_hit?: boolean; window_date?: string;
  hit: boolean; note?: string; reviewed_at: string;
}) {
  await dataClient.collection("review_results").create(input);
  await reload();
}
export async function deleteReviewResult(id: string) {
  await dataClient.collection("review_results").delete(id);
  await reload();
}

// ---- 自动复盘（AutoReviews）----
export async function createAutoReview(input: {
  recommendation_id: string; date: string; report?: string;
  suggestions?: string; rules_patch?: string; updated_skill_prompt?: string;
  applied?: boolean; applied_at?: string; stats?: string; created_at: string;
}) {
  const rec = await dataClient.collection("auto_reviews").create(input);
  await reload();
  return rec;
}
export async function updateAutoReview(id: string, patch: {
  report?: string; suggestions?: string; rules_patch?: string; updated_skill_prompt?: string;
  applied?: boolean; applied_at?: string; stats?: string;
}) {
  await dataClient.collection("auto_reviews").update(id, patch);
  await reload();
}
export async function deleteAutoReview(id: string) {
  await dataClient.collection("auto_reviews").delete(id);
  await reload();
}

// ---- 2026-09-09 持仓监控（Holdings）----
export async function getHoldings(): Promise<Holding[]> {
  return await dataClient.collection("holdings").getFullList<Holding>({ sort: "-created_at" });
}

export async function addHolding(code: string, name?: string, opts?: { cost?: number; qty?: number }): Promise<Holding> {
  const rec = await dataClient.collection("holdings").create({
    code,
    name: name || "",
    ...(opts?.cost !== undefined ? { cost: opts.cost } : {}),
    ...(opts?.qty !== undefined ? { qty: opts.qty } : {}),
    created_at: new Date().toISOString(),
    status: "active",
  });
  await reload();
  return rec as unknown as Holding;
}

export async function updateHolding(id: string, patch: { cost?: number; qty?: number; name?: string; status?: string }) {
  await dataClient.collection("holdings").update(id, patch);
  await reload();
}

export async function deleteHolding(id: string) {
  await dataClient.collection("holdings").delete(id);
  await reload();
}

export async function updateHoldingStatus(id: string, status: string) {
  await dataClient.collection("holdings").update(id, { status });
  await reload();
}

