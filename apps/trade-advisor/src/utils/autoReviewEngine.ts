import { sendAnalysisTask } from "../agent/analysis-request";
// 自动复盘引擎（模块级单例，复用 Blade Agent 会话）
// 流程：1) 拉取推荐股票的次日实际行情+规则引擎评分（/api/gap-up/review-analyze）
//       2) 创建独立 AI 会话，注入复盘 Skill 上下文
//       3) LLM 对比「推荐依据 vs 实际表现」找差异原因，输出结构化改进建议
//       4) 保存 auto_reviews 记录（未应用状态），由用户在 UI 上一键应用

import { STOCK_SKILLS } from "../agent/skills";
import { client as bladeClient, FIXED_MODEL } from "../blade";
import { declareSessionApp } from "../agent/context";
import { dataClient } from "../data-client";

// ---------- 状态 ----------
export type ReviewStage =
  | "idle" | "fetching" | "auth" | "creating" | "analyzing" | "done" | "error";

export interface ReviewProcessStep {
  ts: number;
  text: string;
  kind: "info" | "tool" | "thinking" | "text" | "done" | "error";
}

export interface AutoReviewState {
  stage: ReviewStage;
  steps: ReviewProcessStep[];
  result: any | null;
  error: string | null;
  startedAt: number | null;
  elapsedMs: number;
}

let state: AutoReviewState = {
  stage: "idle", steps: [], result: null, error: null, startedAt: null, elapsedMs: 0,
};
const subs = new Set<() => void>();
let _client: any = null;
let _session: any = null;
let _sessionBusy = false;
const _seenEntries = new Set<string>();

function emit() { subs.forEach((fn) => fn()); }
export function subscribeReview(fn: () => void): () => void {
  subs.add(fn);
  return () => { subs.delete(fn); };
}
export function getReviewState(): AutoReviewState { return state; }
function patch(p: Partial<AutoReviewState>) { state = { ...state, ...p }; emit(); }
function addStep(text: string, kind: ReviewProcessStep["kind"] = "info") {
  state = { ...state, steps: [...state.steps, { ts: Date.now(), text, kind }].slice(-100) };
  emit();
}

async function ensureAuth(client: any): Promise<void> {
  const has = typeof client.hasToken === "function" ? client.hasToken() : !!(client.auth && client.auth.token);
  if (has) return;
  patch({ stage: "auth" });
  addStep("正在连接 Blade Agent（首次需授权）…", "info");
  await client.auth.login();
  addStep("授权完成 ✓", "done");
}

function attachProcessListener(session: any) {
  session.subscribe(() => {
    try {
      const st = session.getState();
      const msgs = st?.messages || [];
      for (const msg of msgs) {
        if (!msg.entry_id || _seenEntries.has(msg.entry_id)) continue;
        _seenEntries.add(msg.entry_id);
        if (msg.tool_calls && msg.tool_calls.length > 0) {
          for (const tc of msg.tool_calls) {
            addStep(`⚙ 调用 ${tc.function?.name || tc.name || "工具"}`, "tool");
          }
        }
        if (msg.reasoning) {
          const r = String(msg.reasoning).slice(0, 100);
          addStep(`🧠 ${r}${String(msg.reasoning).length > 100 ? "…" : ""}`, "thinking");
        }
        if (msg.role === "assistant" && msg.status !== "streaming") {
          const txt = Array.isArray(msg.content)
            ? msg.content.map((c: any) => (typeof c === "string" ? c : c?.text || "")).join("")
            : String(msg.content || "");
          if (txt.trim()) {
            addStep(`✍ ${txt.trim().slice(0, 150)}${txt.trim().length > 150 ? "…" : ""}`, "text");
          }
        }
      }
    } catch { /* ignore */ }
  });
}

async function sendAndWait(session: any, text: string): Promise<string> {
  if (typeof session.send !== "function") throw new Error("SDK 不支持直接发送");
  const ok = await sendAnalysisTask(session, text, "请完成本次推荐复盘。");
  if (!ok) {
    const st = session.getState?.();
    throw new Error(st?.errorMessage || "消息发送失败");
  }
  const t0 = Date.now();
  while (Date.now() - t0 < 240_000) {
    try {
      const st = session.getState();
      const msgs = st?.messages || [];
      const done = !st?.isStreaming && (st?.status === "completed" || st?.status === "failed" || st?.status === "interrupted");
      if (done) {
        const assistantMsgs = msgs.filter((m: any) => m.role === "assistant");
        const lastAssistant = assistantMsgs[assistantMsgs.length - 1];
        if (lastAssistant) {
          const content = lastAssistant.content || lastAssistant.parts || [];
          const textPart = Array.isArray(content)
            ? content.map((c: any) => (typeof c === "string" ? c : c?.text || "")).join(" ")
            : String(content || "");
          if (textPart.trim()) return textPart.trim();
        }
        if (st?.status === "failed") throw new Error(st?.errorMessage || "复盘分析失败");
      }
    } catch (e) { throw e; }
    await new Promise((r) => setTimeout(r, 600));
  }
  throw new Error("等待 AI 回复超时（240s）");
}

function parseReviewResult(resp: string | any): any {
  if (typeof resp === "object" && resp !== null) {
    const o: any = { ...resp };
    if (typeof o.report !== "string" || !o.report.trim()) {
      o.report = JSON.stringify(o).slice(0, 2000) || "AI 复盘完成（无文本报告）";
    }
    if (!Array.isArray(o.suggestions)) o.suggestions = [];
    return o;
  }
  const text = String(resp || "");
  // 先尝试整体是 JSON
  try {
    const obj = JSON.parse(text);
    if (typeof obj === "object") return parseReviewResult(obj);
  } catch { /* fallthrough */ }
  // 再尝试提取 {...} JSON 块
  const m = text.match(/\{[\s\S]*\}/);
  if (m) {
    try {
      const obj = JSON.parse(m[0]);
      if (typeof obj === "object") return parseReviewResult(obj);
    } catch { /* fallthrough */ }
  }
  // 兜底：把原始回复当报告保存，同时提示无法提取结构化建议
  return {
    report: text.trim() ? text.slice(0, 3000) : "AI 未返回复盘报告（可能是空回复）",
    suggestions: [],
    parse_warning: "未能从 AI 回复中提取结构化改进建议，仅保留原始报告文本",
  };
}

// 从 数据库 读取所选 Skill 的最新提示词（一键应用改进后自动生效）
// skillName: 推荐记录所用 Skill 名（默认 stock-gap-up）
async function getSkillPromptByName(skillName?: string | null): Promise<{ prompt: string | null; description: string | null; found: boolean }> {
  const name = skillName || "stock-gap-up";
  try {
    const list = await dataClient.collection("skills").getList<{ id: string; name: string; description?: string; file_markdown?: string }>(1, 100, {});
    const s = list.items.find((x: any) => x.name === name);
    if (s) return { prompt: s.file_markdown ?? null, description: s.description ?? null, found: true };
    return { prompt: null, description: null, found: false };
  } catch { return { prompt: null, description: null, found: false }; }
}

// ---------- 主入口：自动复盘找原因 ----------
export async function runAutoReview(input: {
  rec: any;                    // 推荐记录
  reviewResults: any[];        // 该记录已录入的复盘（次日开盘结果）
  onSaved?: (autoReview: any) => void;
}): Promise<any> {
  if (state.stage === "fetching" || state.stage === "creating" || state.stage === "analyzing" || state.stage === "auth") {
    return state.result;
  }
  _seenEntries.clear();
  state = {
    stage: "idle", steps: [], result: null, error: null, startedAt: Date.now(), elapsedMs: 0,
  };
  emit();
  addStep("开始自动复盘：拉取推荐股票的次日实际表现…", "info");

  try {
    // 0) 客户端就绪
    if (!_client) {
      const c = bladeClient;
      if (!c) throw new Error("Blade Agent 未就绪，请先打开 AI 助手面板完成连接");
      _client = c;
    }

    // 1) 解析推荐记录
    const picks = (() => {
      const v = (input.rec as any).picks;
      if (Array.isArray(v)) return v;
      try { return JSON.parse(v || "[]"); } catch { return []; }
    })() || [];
    const snap = (() => {
      const v = (input.rec as any).market_snapshot;
      if (v && typeof v === "object") return v;
      try { return JSON.parse(v || "{}"); } catch { return {}; }
    })() || {};
    const codes = picks.map((p: any) => String(p.code || "")).filter(Boolean);
    if (codes.length === 0) throw new Error("该推荐记录没有可复盘的股票");

    // 2) 拉取次日行情 + 规则引擎评分（含当前配置）
    patch({ stage: "fetching" });
    const fresh = Date.now();
    const ra = await fetch(`/api/gap-up/review-analyze?codes=${encodeURIComponent(codes.join(","))}&fresh=${fresh}`, { cache: "no-store" })
      .then((r) => r.json());
    if (ra?.error) throw new Error(ra.error);
    const stocks = Array.isArray(ra?.stocks) ? ra.stocks : [];
    if (stocks.length === 0) throw new Error("次日行情拉取失败，请确认行情网关可用");
    addStep(`次日行情就绪：${stocks.length} 只（今开/昨收/技术面/规则评分）`, "done");

    // 3) 组装复盘输入：推荐依据 vs 实际表现 + 规则引擎评分 + 配置
    const reviewedBySymbol = new Map<string, any>();
    (input.reviewResults || []).forEach((r: any) => reviewedBySymbol.set(r.symbol, r));
    const picksWithResult = picks.map((p: any) => {
      const rv = reviewedBySymbol.get(String(p.code));
      const live = stocks.find((s: any) => String(s.code) === String(p.code));
      return {
        code: p.code, name: p.name, sector: p.sector,
        expected_gap: p.expected_gap, gap_prob: p.gap_prob,
        reasons: p.reasons || [], risks: p.risks || [],
        six_dim: p.six_dim || null,   // 2026-08-24：推荐时六维评分（复盘对比维度分值 vs 实际表现）
        actual: rv ? {
          gap_pct: rv.gap_pct, open_price: rv.open_price, prev_close: rv.prev_close, hit: rv.hit, note: rv.note,
          // 2026-08-24 新口径：9:30-9:50 窗口（冲高/末时点/命中）
          window_high_pct: rv.window_high_pct, at_end_pct: rv.at_end_pct, window_hit: rv.window_hit,
        } : null,
        live: live ? {
          last: live.quote?.last, open: live.quote?.open, prev_close: live.quote?.prev_close,
          change_pct: live.quote?.change_pct, time: live.quote?.time,
          score: live.score, reasons: live.reasons, flags: live.flags,
          // 2026-08-24：实时拉取的 9:30-9:50 窗口数据（新口径复盘原料）
          window: live.window ? {
            window_high_pct: live.window.window_high_pct, at_end_pct: live.window.at_end_pct,
            window_high: live.window.window_high, at_end: live.window.at_end,
            hit: live.window.hit, hit_min_pct: live.window.hit_min_pct,
            end_floor_pct: live.window.end_floor_pct, src: live.window.src,
          } : null,
          tech_summary: live.tech ? {
            rsi14: live.tech.rsi14, pos_in_60d: live.tech.pos_in_60d,
            bull_align: live.tech.bull_align, above_ma20: live.tech.above_ma20,
            macd_gold_cross: live.tech.macd_gold_cross, chip_conc: live.tech.chip_conc,
            oversold: live.tech.oversold,
          } : null,
        } : null,
      };
    });

    // 4) 授权 + 创建会话（注入推荐所用 Skill 的最新提示词作为上下文）
    await ensureAuth(_client);
    patch({ stage: "creating" });
    const usedSkillName = (input.rec as any).skill_id || "stock-gap-up";
    addStep(`创建 AI 复盘会话（注入分析 Skill「${usedSkillName}」）…`, "info");
    const skillInfo = await getSkillPromptByName(usedSkillName);
    const baseSkill = STOCK_SKILLS.find((s: any) => s.name === usedSkillName);
    const skillPrompt = skillInfo.prompt || (baseSkill ? baseSkill.prompt : "");
    const skillDescription = skillInfo.description || (baseSkill ? baseSkill.description : "次日9:30-9:50窗口上涨判断");
    const session = await _client.sessions.create({
      config: { model: FIXED_MODEL },
      intent: "9:30-9:50窗口上涨自动复盘",
      skills: [{
        name: `myorg/${usedSkillName}`,
        files: [{ path: "SKILL.md", content: `# ${usedSkillName}\n\n${skillDescription}\n\n${skillPrompt}` }],
      }],
    });
    try { await declareSessionApp(session); } catch { /* 可选 */ }
    _session = session;
    patch({ stage: "analyzing" });
    attachProcessListener(session);
    addStep("会话就绪 ✓，AI 开始找差异原因…", "done");

    // 5) 发送复盘 prompt
    const userMsg = JSON.stringify({
      task: "你是A股短线交易复盘分析师。下面是一次「9:30-9:50 窗口上涨推荐」的完整回放：推荐日的市场快照与推荐依据（picks），以及次日实际表现（live 实时行情/9:30-9:50窗口走势/规则引擎评分、actual 已录入的复盘结果）。\n" +
        "【命中口径（2026-08-24 用户确认）】命中 = 次日 9:30-9:50 窗口内最高价较昨收冲高 ≥ window_hit_min_pct（默认1.0%），且 9:50 时点价较昨收不深跌（≥ window_end_floor_pct，默认-1.0%）。即：盘中冲高到 1% 以上就算有溢价可卖（高开低走但仍有溢价也算命中）；若开盘高开但 9:50 前就跌破-1%则不算命中。\n" +
        "1) **逐只找差异原因**：每只推荐股，对比「推荐时依据（reasons/expected_gap/gap_prob + six_dim 六维评分）」与「次日实际表现（重点看 window_high_pct 窗口冲高幅度、at_end_pct 9:50时点幅度、window_hit 命中与否）」，判断命中/未命中，分析为什么——是消息面没发酵、主力出货、技术指标失真、还是规则权重/阈值设置不当？**特别检查六维评分中哪一维分值失真（如资金维度给高分的票次日主力出货、板块维度给高分的票次日板块低开）**。特别注意区分「高开了但窗口没冲高」和「高开低走破位」两类失败模式。\n" +
        "2) **诊断规则引擎**：下方 rules_config 是当前规则引擎的权重与阈值（含 window_start/window_end/window_hit_min_pct/window_end_floor_pct 窗口参数）。结合 actual 命中情况，指出哪些权重偏高（导致错选）、哪些偏低（导致漏选）、哪些阈值不合理（包括窗口参数本身是否需要调整，如冲高门槛 1.0% 是否合适）。\n" +
        "3) **输出结构化改进建议（必须）**，按以下格式输出（这是系统要求的固定契约，漏填会导致改进无法一键应用）：\n" +
        "   - suggestions 数组（可空）：每项 {target: \"skill\" 或 \"rules\", title, description, skill_patch?}。target='skill' 时 skill_patch 给具体可执行的提示词片段（如\"将量比区间改为1.3-2.2\"\"新增XX剔除条件\"）；target='rules' 时描述要指出改哪个参数。\n" +
        "   - rules_patch 对象（可空）：直接给出规则引擎参数补丁，必须是 {\"weights\": {...}, \"thresholds\": {...}} 结构，键名必须与下方 rules_config 的 weights/thresholds 键完全一致，值必须是具体数值（如 \"bull_align\": 3、\"vol_ratio_min\": 1.3、\"window_hit_min_pct\": 1.5）。不需要改动的键不要放进来。\n" +
        "   - updated_skill_prompt 字符串（可空）：改进后的完整 Skill 提示词全文（在原五层过滤逻辑基础上整合所有 skill 改进，可直接替换旧版使用）；若没有 skill 改动则省略。\n" +
        "4) 最后给出 report：本次复盘总结（markdown，含窗口口径命中率、主要失误模式——如\"高开低走\"\"冲高不足1%\"\"9:50破位\"，下一交易日注意事项）。\n" +
        "只输出一个可解析的 JSON 对象，不要输出其他内容。JSON 结构：{\"report\": \"...\", \"suggestions\": [...], \"rules_patch\": {\"weights\":{...},\"thresholds\":{...}}, \"updated_skill_prompt\": \"...\"}",
      recommendation: {
        date: input.rec.date,
        summary: input.rec.summary || "",
        market_snapshot: snap,
      },
      picks: picksWithResult,
      rules_config: ra.rules_config || {},
      stats: {
        total: picksWithResult.length,
        reviewed: picksWithResult.filter((p: any) => p.actual).length,
        hits: picksWithResult.filter((p: any) => p.actual?.hit).length,
        // 2026-08-24 窗口口径：有窗口数据的命中数（live.window.hit）
        window_hits: picksWithResult.filter((p: any) => p.live?.window?.hit).length,
        window_total: picksWithResult.filter((p: any) => p.live?.window).length,
      },
    }, null, 2);

    addStep("AI 复盘分析中（逐只对比依据 vs 表现）…", "info");
    const resp = await sendAndWait(session, userMsg);
    const parsed = parseReviewResult(resp);

    const elapsed = Date.now() - (state.startedAt || Date.now());
    patch({ stage: "done", result: { ...parsed, raw: typeof resp === "string" ? resp : JSON.stringify(resp) }, elapsedMs: elapsed });
    addStep("✅ 复盘完成", "done");
    return parsed;
  } catch (e: any) {
    patch({ stage: "error", error: e?.message || String(e) });
    addStep(`❌ ${e?.message || String(e)}`, "error");
    throw e;
  } finally {
    _sessionBusy = false;
  }
}

export function resetAutoReview() {
  patch({ stage: "idle", steps: [], result: null, error: null });
}
