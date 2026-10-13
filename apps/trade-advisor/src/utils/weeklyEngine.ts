import { sendAnalysisTask } from "../agent/analysis-request";
// 周度总结引擎（模块级单例，复用 Blade Agent 会话）
// 流程：1) 拉取周度数据（/api/gap-up/weekly-analyze：涨停池+涨幅榜+板块资金候选池，统计各维度信号胜率）
//       2) 创建独立 AI 会话，注入 stock-gap-up Skill 上下文
//       3) LLM 基于统计数据生成周度总结报告（本周市场特征、信号有效性、下周策略建议）
//       4) 保存 weekly_reports 记录（数据库），供回顾对比

import { STOCK_SKILLS } from "../agent/skills";
import { client as bladeClient, FIXED_MODEL } from "../blade";
import { declareSessionApp } from "../agent/context";
import { dataClient } from "../data-client";

// ---------- 状态 ----------
export type WeeklyStage =
  | "idle" | "fetching" | "auth" | "creating" | "analyzing" | "done" | "error";

export interface WeeklyProcessStep {
  ts: number;
  text: string;
  kind: "info" | "tool" | "thinking" | "text" | "done" | "error";
}

export interface WeeklyState {
  stage: WeeklyStage;
  steps: WeeklyProcessStep[];
  result: any | null;
  error: string | null;
  startedAt: number | null;
  elapsedMs: number;
}

let state: WeeklyState = {
  stage: "idle", steps: [], result: null, error: null, startedAt: null, elapsedMs: 0,
};
const subs = new Set<() => void>();
let _client: any = null;
let _session: any = null;
const _seenEntries = new Set<string>();

function emit() { subs.forEach((fn) => fn()); }
export function subscribeWeekly(fn: () => void): () => void {
  subs.add(fn);
  return () => { subs.delete(fn); };
}
export function getWeeklyState(): WeeklyState { return state; }
function patch(p: Partial<WeeklyState>) { state = { ...state, ...p }; emit(); }
function addStep(text: string, kind: WeeklyProcessStep["kind"] = "info") {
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
  const ok = await sendAnalysisTask(session, text, "请完成本次周度总结。");
  if (!ok) {
    const st = session.getState?.();
    throw new Error(st?.errorMessage || "消息发送失败");
  }
  const t0 = Date.now();
  while (Date.now() - t0 < 300_000) {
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
        if (st?.status === "failed") throw new Error(st?.errorMessage || "周度分析失败");
      }
    } catch (e) { throw e; }
    await new Promise((r) => setTimeout(r, 600));
  }
  throw new Error("等待 AI 回复超时（300s）");
}

// ---------- 主入口：周度总结 ----------
export async function runWeeklyAnalysis(input: { skillId?: string | null } = {}): Promise<any> {
  if (state.stage === "fetching" || state.stage === "creating" || state.stage === "analyzing" || state.stage === "auth") {
    return state.result;
  }
  _seenEntries.clear();
  state = {
    stage: "idle", steps: [], result: null, error: null, startedAt: Date.now(), elapsedMs: 0,
  };
  emit();
  addStep("开始周度总结：抓取本周涨停池/涨幅榜/板块资金候选池…", "info");

  try {
    // 0) 客户端就绪
    if (!_client) {
      const c = bladeClient;
      if (!c) throw new Error("Blade Agent 未就绪，请先打开 AI 助手面板完成连接");
      _client = c;
    }

    // 1) 拉取周度数据（涨停池+涨幅榜+板块资金候选池，统计信号胜率）
    patch({ stage: "fetching" });
    const fresh = Date.now();
    addStep("抓取近 5 个交易日涨停池/涨幅榜/板块资金/快讯…（约 10-30 分钟，请耐心等待）", "info");
    const wa = await fetch(`/api/gap-up/weekly-analyze?fresh=${fresh}`, { cache: "no-store" })
      .then((r) => r.json());
    if (wa?.error) throw new Error(wa.error);
    if (!wa?.candidate_count) throw new Error("周度数据为空，请确认行情网关可用（涨停池为空可能是非交易日）");
    addStep(`周度数据就绪：${wa.range?.start} ~ ${wa.range?.end}，候选 ${wa.candidate_count} 只，>70% 候选 ${wa.over70_count} 只 · 中报消息 ${wa.midterm_reports?.matched ?? 0} 条`, "done");

    // 2) 授权 + 创建会话（注入 stock-gap-up Skill 提示词）
    await ensureAuth(_client);
    patch({ stage: "creating" });
    const usedSkillName = input.skillId || "stock-gap-up";
    addStep(`创建 AI 会话（注入分析 Skill「${usedSkillName}」）…`, "info");
    const baseSkill = STOCK_SKILLS.find((s: any) => s.name === usedSkillName);
    const skillPrompt = baseSkill?.prompt || "";
    const session = await _client.sessions.create({
      config: { model: FIXED_MODEL },
      intent: "周度总结分析",
      skills: [{
        name: `myorg/${usedSkillName}`,
        files: [{ path: "SKILL.md", content: `# ${usedSkillName}\n\n${baseSkill?.description || ""}\n\n${skillPrompt}` }],
      }],
    });
    try { await declareSessionApp(session); } catch { /* 可选 */ }
    _session = session;
    patch({ stage: "analyzing" });
    attachProcessListener(session);
    addStep("会话就绪 ✓，AI 生成周度总结报告…", "done");

    // 3) 发送周度分析 prompt
    const userMsg = JSON.stringify({
      task: "你是A股短线交易策略分析师。下面是一周（近5个交易日）的A股行情数据快照：涨停池逐日明细（含连板/炸板/封单）、全市场涨幅榜非涨停强势股、板块资金流、消息快讯、近两周上市公司中报/半年报专项消息，以及系统规则引擎对候选池的六维评分（技术/筹码/资金/消息/情绪/板块）与信号胜率统计。\n" +
        "请完成三件事：\n" +
        "1) **本周市场特征总结**：结合大盘环境（涨停家数/趋势/缩量）、涨停池连板高度与板块分布，总结本周市场风格（题材炒作/权重护盘/缩量轮动等）、赚钱效应强弱。\n" +
        "2) **信号有效性分析**：基于 signal_stats（命中各信号的候选平均窗口上涨概率 vs 整体），指出哪些六维信号本周最有效（命中后概率显著更高）、哪些信号失效或反指（命中后概率不高）。给出每个信号的分析结论，帮助改进预测逻辑。\n" +
        "3) **中报影响与下周策略建议**：必须单独分析 midterm_reports 中的上市公司中报/半年报，区分业绩增长、业绩下滑、利润分化和仅发布说明会/摘要等情况；总结对具体公司、行业板块和市场风格的影响。然后给出下周（特别是下周一）的板块方向与个股特征建议（如：超跌多日反弹/科技修复/防御一日游风险等），以及如何更准确预测次日 9:30-9:50 窗口上涨（冲高≥1% 且 9:50 不深跌）的改进方向。\n" +
        "只输出一个可解析的 JSON 对象，不要输出其他内容。JSON 结构：{\"summary\": \"一句话总结\", \"report\": \"完整周报（markdown）\", \"next_week_focus\": [\"下周重点关注方向1\", \"方向2\"]}",
      range: wa.range,
      market: wa.market,
      day_pools: wa.day_pools || [],
      sector_flow: wa.sector_flow || [],
      news: wa.news || [],
      midterm_reports: wa.midterm_reports || { matched: 0, items: [], source_stats: {}, source_errors: [] },
      dim_summary: wa.dim_summary || {},
      signal_stats: wa.signal_stats || [],
      top_candidates: (wa.top_candidates || []).map((c: any) => ({
        code: c.code, name: c.name, hybk: c.hybk, base_gap_prob: c.base_gap_prob,
        six_dim: c.six_dim, in_days: c.in_days, max_board: c.max_board,
      })),
    }, null, 2);

    addStep("AI 周度分析中（市场特征/信号有效性/下周策略）…", "info");
    const resp = await sendAndWait(session, userMsg);
    let parsed: any = {};
    try {
      const m = String(resp).match(/\{[\s\S]*\}/);
      parsed = m ? JSON.parse(m[0]) : {};
    } catch { parsed = { report: String(resp).slice(0, 3000) }; }
    const report = typeof parsed.report === "string" && parsed.report.trim() ? parsed.report : String(resp).slice(0, 3000);

    const elapsed = Date.now() - (state.startedAt || Date.now());
    const out = {
      ...parsed,
      report,
      summary: parsed.summary || report.slice(0, 120),
      next_week_focus: Array.isArray(parsed.next_week_focus) ? parsed.next_week_focus : [],
      range: wa.range,
      market: wa.market,
      dim_summary: wa.dim_summary,
      signal_stats: wa.signal_stats,
      top_candidates: wa.top_candidates,
      midterm_reports: wa.midterm_reports,
      raw: String(resp).slice(0, 4000),
    };
    patch({ stage: "done", result: out, elapsedMs: elapsed });
    addStep("✅ 周度总结完成", "done");
    return out;
  } catch (e: any) {
    patch({ stage: "error", error: e?.message || String(e) });
    addStep(`❌ ${e?.message || String(e)}`, "error");
    throw e;
  } finally {
    _sessionBusy = false;
  }
}

// 供 UI 判断是否运行中
export function weeklyBusy(): boolean {
  return ["fetching", "creating", "analyzing", "auth"].includes(state.stage);
}
let _sessionBusy = false;
