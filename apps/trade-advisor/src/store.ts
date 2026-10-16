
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
    emit();

    await ensureDefaultGapUpSkill(skillsNorm);
  } catch (e: any) {
    console.error("[store] loadAll failed:", e);
    state = { ...state, loading: false, error: e?.message || String(e) };
  }
  if (state.loading) state = { ...state, loading: false };
  emit();
}

let _loadingInFlight = false;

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
    if (state.recommendations.length === 0 && state.skills.length === 0) ensureLoad();
    return () => { subs.delete(fn); };
  }, []);
  return state;
}

export function getAppData(): AppDataState {
  return state;
}

export async function reload() {
  if (_loadingInFlight) return;
  _loadingInFlight = true;
  try { await loadAll(); } finally { _loadingInFlight = false; }
}

// 默认 Skill 自动落库：首次运行时把当前分析方法（stock-gap-up）写入 Skill 库并标记 is_default=true
// 之后用户可在 Skill 库中编辑它；若已有同名 Skill 但未标记默认，则补标默认（仅当没有其他默认时）
// 注意：loadAll 可能被多次触发（React StrictMode / 多组件订阅），必须防重——用模块级 Promise 串行化，
// 避免并发时重复创建同名 Skill。
let _ensureDefaultPromise: Promise<void> | null = null;

async function ensureDefaultGapUpSkill(skillsNorm: Skill[]) {
  if (dataClient.authStore.record?.role !== "admin") return;
  if (skillsNorm.some((s) => s.name === "stock-gap-up" || s.is_default)) {
    return;
  }
  if (_ensureDefaultPromise) return _ensureDefaultPromise;
  _ensureDefaultPromise = (async () => {
    try {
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

const LS_VERIFIED_KEY = "gap-up.verifiedRecs";

function loadVerified(): Record<string, string> {
  try {
    const v = localStorage.getItem(LS_VERIFIED_KEY);
    const o = v ? JSON.parse(v) : {};
    return o && typeof o === "object" ? o : {};
  } catch { return {}; }
}
function saveVerified(m: Record<string, string>) {
  try { localStorage.setItem(LS_VERIFIED_KEY, JSON.stringify(m)); } catch {   }
}

export async function verifyRecommendationWindows(
  recommendations: Recommendation[], date?: string,
): Promise<{ verified: number; stats: any | null }> {
  const today = date || new Date().toISOString().slice(0, 10);
  const done = loadVerified();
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
      if (tagByCode.size === 0) continue;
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

export function getDefaultSkill(skills: Skill[]): Skill | null {
  return (
    skills.find((s) => s.is_default)
    ?? skills.find((s) => s.name === "stock-gap-up")
    ?? null
  );
}

export function getCompatibleSkills(skills: Skill[]): Skill[] {
  const seen = new Set<string>();
  return skills.filter((s) => {
    if (!isGapUpCompatibleSkill(s.name, s.description)) return false;
    if (seen.has(s.name)) return false;
    seen.add(s.name);
    return true;
  });
}

export async function createSkill(input: { name: string; description: string; prompt: string }) {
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

export async function saveToReview(input: {
  date: string; created_at: string; picks: string; market_snapshot?: string;
  action: string; summary?: string; raw?: string; skill_id?: string;
}): Promise<{ created: any; replaced: string[] }> {
  let picksNorm = input.picks;
  try {
    const arr = JSON.parse(picksNorm);
    if (Array.isArray(arr) && arr.length === 0) picksNorm = JSON.stringify([{ code: "", name: "（空仓）", note: "空仓" }]);
  } catch {   }
  const rec = await dataClient.collection("recommendations").create({ ...input, summary: input.summary ? Array.from(input.summary).slice(0, 5000).join("") : input.summary, picks: picksNorm });
  await reload();
  return { created: rec, replaced: [] };
}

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

