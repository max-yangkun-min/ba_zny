import { sendAnalysisTask } from "../agent/analysis-request";
// 开盘前分析引擎（模块级单例）
// 场景：早上 8:00-9:20 开盘前。数据 = 昨日A股收盘快照 + 隔夜美股/中概 + 隔夜消息 + 隔夜公告 + 港股收盘
// 目标：预测今日开盘后哪些板块/股票可能上涨（参考方向，不构成买入建议）
//
// 与 analyzeEngine（次日窗口上涨推荐）一致的原则：
//  1. 每次点击重新抓取实时数据（?fresh=时间戳 绕过网关缓存，fetch 加 cache:no-store）
//  2. 每次分析新建独立 AI 会话（不复用），避免历史上下文污染
//  3. 过程日志实时可见（抓取→会话→分析→完成，按 entry_id 去重）
//  4. 数据源限流/缺失时如实呈现，宁缺毋滥

import { STOCK_SKILLS } from "../agent/skills";
import { client as bladeClient, FIXED_MODEL } from "../blade";
import { declareSessionApp } from "../agent/context";
import { dataClient } from "../data-client";

// ---------- 状态 ----------
export type PremarketStage =
  | "idle"        // 空闲
  | "fetching"    // 抓取隔夜数据
  | "auth"        // 连接/授权 Blade Agent
  | "creating"    // 创建会话
  | "analyzing"   // 大模型分析中
  | "done"        // 完成
  | "error";      // 失败

export interface PremarketStep {
  ts: number;
  text: string;
  kind: "info" | "tool" | "thinking" | "text" | "done" | "error";
}

export interface PremarketState {
  stage: PremarketStage;
  steps: PremarketStep[];
  dataInfo: string;
  result: any | null;
  error: string | null;
  sessionId: string | null;
  startedAt: number | null;
  elapsedMs: number;
}

let state: PremarketState = {
  stage: "idle", steps: [], dataInfo: "", result: null,
  error: null, sessionId: null, startedAt: null, elapsedMs: 0,
};
const subs = new Set<() => void>();
let _client: any = null;
let _session: any = null;

function emit() { subs.forEach((fn) => fn()); }
export function subscribePremarket(fn: () => void): () => void {
  subs.add(fn);
  return () => { subs.delete(fn); };
}
export function getPremarketState(): PremarketState { return state; }

function patch(p: Partial<PremarketState>) {
  state = { ...state, ...p };
  emit();
}
function addStep(text: string, kind: PremarketStep["kind"] = "info") {
  state = {
    ...state,
    steps: [...state.steps, { ts: Date.now(), text, kind }].slice(-100),
  };
  emit();
}

// ---------- 授权（缓存 token） ----------
async function ensureAuth(client: any): Promise<void> {
  const has = typeof client.hasToken === "function" ? client.hasToken() : !!(client.auth && client.auth.token);
  if (has) return;
  patch({ stage: "auth" });
  addStep("正在连接 Blade Agent（首次需授权）…", "info");
  await client.auth.login();
  addStep("授权完成 ✓", "done");
}

// ---------- 抓取开盘前数据（每次点击重新抓取，绕过缓存） ----------
async function fetchPremarketData() {
  const t0 = Date.now();
  const fresh = Date.now();
  const opts: RequestInit = { cache: "no-store" };
  const j = (p: Promise<Response>) => p.then((r) => r.json());
  addStep("抓取隔夜数据：美股收盘 / 中概 / 港股 / 隔夜消息 / 公司公告 / 昨日A股快照…", "info");
  const data = await j(fetch(`/api/gap-up/premarket?fresh=${fresh}`, opts));
  if (!data || data.error) {
    throw new Error(`开盘前数据抓取失败：${data?.error || "无数据"}`);
  }
  const ms = Date.now() - t0;
  const us = data.us_indexes || [];
  const usW = data.us_watch || {};
  const hk = data.hk_close || {};
  const ann = data.announcements || [];
  const news = data.overnight_news || [];
  const m = (data.a_prev_close || {}).market || {};
  const pct = (x: any) => (x && typeof x.pct === "number" ? `${x.pct >= 0 ? "+" : ""}${x.pct}%` : "—");
  const usDesc = us.length ? us.map((x: any) => `${x.name} ${pct(x)}`).join(" / ") : "无";
  addStep(`数据抓取完成（${ms}ms）：${usDesc} · 美股关注 ${usW.tech?.length ?? 0}+中概 ${usW.cn?.length ?? 0} · 港股 ${hk.indexes?.length ?? 0}指数 · 公告 ${ann.length} 条 · 隔夜快讯 ${news.length} 条 · 昨日涨停 ${m.limit_up_count ?? "—"}`, "done");
  return { data, fetched_ms: ms, fetched_at: new Date().toLocaleTimeString("zh-CN", { hour12: false }) };
}

// ---------- 创建独立会话（注入开盘前分析 Skill） ----------
async function getSession(client: any): Promise<any> {
  patch({ stage: "creating" });
  addStep("创建 AI 会话（注入 stock-premarket 开盘前分析 Skill）…", "info");
  const skills = STOCK_SKILLS.map((s: any) => ({ ...s }));
  // 尝试用 Skill 库里最新版 stock-premarket（若用户编辑过）
  let chosenPrompt = skills.find((s: any) => s.name === "stock-premarket")?.prompt || "";
  try {
    const list = await dataClient.collection("skills").getList<{ name: string; file_markdown?: string }>(1, 100, {});
    const updated = list.items.find((x: any) => x.name === "stock-premarket" && x.file_markdown);
    if (updated) {
      chosenPrompt = updated.file_markdown;
      addStep(`已加载 Skill 库新版「stock-premarket」`, "info");
    }
  } catch { /* Skill 库不可用时用内置默认 */ }
  const session = await client.sessions.create({
      config: { model: FIXED_MODEL },
    intent: "开盘前分析",
    skills: [{
      name: "myorg/stock-premarket",
      files: [{ path: "SKILL.md", content: `# stock-premarket\n\n${chosenPrompt}` }],
    }],
  });
  try {
    await declareSessionApp(session);
  } catch { /* 可选 */ }
  _session = session;
  addStep("会话就绪 ✓（分析框架：stock-premarket 开盘前分析）", "done");
  return session;
}

// ---------- 订阅实时过程（按 entry_id 去重） ----------
const _seenEntries = new Set<string>();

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
            const name = tc.function?.name || tc.name || "工具";
            addStep(`⚙ 调用 ${name}`, "tool");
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

// ---------- 发送并等待（带过程，最多 180s） ----------
async function sendAndWait(session: any, text: string): Promise<string> {
  if (typeof session.send !== "function") throw new Error("SDK 不支持直接发送");
  const ok = await sendAnalysisTask(session, text, "请完成本次开盘前分析。");
  if (!ok) {
    const st = session.getState?.();
    throw new Error(st?.errorMessage || "消息发送失败");
  }
  const t0 = Date.now();
  while (Date.now() - t0 < 180_000) {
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
        if (st?.status === "failed") throw new Error(st?.errorMessage || "分析失败");
      }
    } catch (e) {
      throw e;
    }
    await new Promise((r) => setTimeout(r, 600));
  }
  throw new Error("等待 AI 回复超时（180s）");
}

// ---------- 解析结果 ----------
function parsePremarketResult(resp: string | any): any {
  if (typeof resp === "object" && resp !== null) return resp;
  const text = String(resp || "");
  const m = text.match(/\{[\s\S]*\}/);
  if (m) {
    try { return JSON.parse(m[0]); } catch { /* fallthrough */ }
  }
  return { summary: text.slice(0, 500) };
}

// ---------- 清理上一次分析的会话（清除旧记忆，本次全新开始） ----------
async function cleanupPreviousSession() {
  const session = _session;
  _session = null;
  if (!session) return;
  const sid = session.sessionId;
  // 本地释放连接
  try { if (typeof session.dispose === "function") session.dispose(); } catch { /* ignore */ }
  // 服务端删除旧会话（从历史会话列表中移除，避免上一次分析的记忆残留）
  if (sid && _client && typeof _client.sessions?.deleteSession === "function") {
    try {
      await _client.sessions.deleteSession(sid, { deleteWorkspace: true });
      addStep(`已清除上一次分析会话（${sid.slice(0, 8)}…）`, "info");
    } catch {
      addStep("上次会话清理失败（忽略，不影响本次分析）", "info");
    }
  }
}

// ---------- 主入口：一键开盘前分析 ----------
export async function runPremarketAnalysis(): Promise<any> {
  if (state.stage === "fetching" || state.stage === "creating" || state.stage === "analyzing" || state.stage === "auth") {
    return state.result;
  }
  _seenEntries.clear();
  state = {
    stage: "idle", steps: [], dataInfo: "", result: null,
    error: null, sessionId: null, startedAt: Date.now(), elapsedMs: 0,
  };
  emit();
  addStep("开始开盘前分析…", "info");

  try {
    // 0) 清除上一次分析的会话记忆（旧结果已被上面重置覆盖，这里删掉旧 AI 会话）
    await cleanupPreviousSession();

    // 1) 客户端就绪
    const client = _client;
    if (!client) {
      const c = bladeClient;
      if (!c) throw new Error("Blade Agent 未就绪，请先打开 AI 助手面板完成连接");
      _client = c;
    }

    // 2) 抓隔夜数据
    patch({ stage: "fetching" });
    const { data } = await fetchPremarketData();
    const us = data.us_indexes || [];
    const usW = data.us_watch || {};
    const hk = data.hk_close || {};
    const ann = data.announcements || [];
    const news = data.overnight_news || [];
    const apc = data.a_prev_close || {};
    const m = apc.market || {};
    const pct = (x: any) => (x && typeof x.pct === "number" ? `${x.pct >= 0 ? "+" : ""}${x.pct}%` : "—");
    patch({ dataInfo: `隔夜：${us.map((x: any) => `${x.name}${pct(x)}`).join(" ")} · 公告 ${ann.length} 条 · 快讯 ${news.length} 条 · 昨日涨停 ${m.limit_up_count ?? "—"}` });

    // 3) 授权
    await ensureAuth(_client);

    // 4) 创建全新会话
    const session = await getSession(_client);
    patch({ sessionId: session.sessionId, stage: "analyzing" });
    attachProcessListener(session);

    // 5) 组装 prompt
    const userMsg = JSON.stringify({
      task: "这是全新的开盘前分析任务，仅依据本次提供的 us_indexes / us_watch / hk_close / announcements / overnight_news / major_events / a_prev_close 数据独立判断，不要参考或沿用任何历史对话结论。分析目标：预测今日开盘后哪些板块和股票可能上涨（参考方向，不构成买入建议）。宁缺毋滥：无明确隔夜催化的方向不硬凑。对国内外上市公司财报、业绩指引、订单/中标、客户定点、量产/新品/技术进展必须优先核查；海外龙头只做有证据的产业链映射，不凭空生成A股代码。",
      fetched_at: data.fetched_at,
      us_indexes: us.map((x: any) => ({ name: x.name, last: x.last, pct: x.pct, time: x.time })),
      us_watch: {
        tech: (usW.tech || []).map((x: any) => ({ name: x.name, pct: x.pct, cn_sector: x.cn_sector })),
        cn: (usW.cn || []).map((x: any) => ({ name: x.name, pct: x.pct, cn_sector: x.cn_sector })),
        big_movers: (usW.big_movers || []).map((x: any) => ({ name: x.name, pct: x.pct, cn_sector: x.cn_sector })),
      },
      hk_close: {
        indexes: (hk.indexes || []).map((x: any) => ({ name: x.name, last: x.last, pct: x.pct })),
        stocks: (hk.stocks || []).map((x: any) => ({ name: x.name, pct: x.pct, cn_sector: x.cn_sector })),
      },
      major_events: (data.major_events || []).slice(0, 20),
      announcements: (ann || []).slice(0, 50).map((x: any) => ({
        code: x.code, codes: x.codes, name: x.name, names: x.names, title: x.title, text: x.text, category: x.category,
        tone: x.tone, importance: x.importance, time: x.time, is_major: x.is_major, event_type: x.event_type,
        impact_sectors: x.impact_sectors, mapped_sectors: x.mapped_sectors, evidence_terms: x.evidence_terms,
      })),
      overnight_news: (news || []).slice(0, 80).map((x: any) => ({
        date: x.date, time: x.time, title: x.title, text: x.text, tag: x.tag,
        tone: x.tone, importance: x.importance, is_major: x.is_major, event_type: x.event_type,
        mapped_sectors: x.mapped_sectors, company_entities: x.company_entities, evidence_terms: x.evidence_terms,
      })),
      a_prev_close: {
        market: {
          limit_up_count: m.limit_up_count, max_boards: m.max_boards,
          level: m.level, index_trend: m.index_trend,
          indexes: (m.indexes || []).map((i: any) => ({ name: i.name, last: i.last, above_ma20: i.above_ma20, bull_align: i.bull_align, chg_5d: i.chg_5d })),
        },
        sector_flow: (apc.sector_flow || []).slice(0, 15),
        gainers: (apc.gainers || []).slice(0, 20).map((g: any) => ({ code: g.code, name: g.name, pct: g.pct, hybk: g.industry || g.hybk || "" })),
      },
    }, null, 2);

    addStep("大模型分析隔夜信息，预测今日热点板块…", "info");
    const resp = await sendAndWait(session, userMsg);
    const parsed = parsePremarketResult(resp);

    patch({
      stage: "done",
      result: { ...parsed, raw: typeof resp === "string" ? resp : JSON.stringify(resp) },
      elapsedMs: Date.now() - (state.startedAt || Date.now()),
    });
    addStep("✅ 开盘前分析完成", "done");
    return parsed;
  } catch (e: any) {
    patch({ stage: "error", error: e?.message || String(e) });
    addStep(`❌ ${e?.message || String(e)}`, "error");
    throw e;
  }
}

// ---------- 供 UI 调用的工具 ----------
export function resetPremarket() {
  patch({ stage: "idle", steps: [], result: null, error: null });
}
