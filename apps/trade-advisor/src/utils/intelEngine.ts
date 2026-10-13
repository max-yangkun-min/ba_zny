import { sendAnalysisTask } from "../agent/analysis-request";
// 利好利空全景分析引擎（模块级单例）
// 场景：早上 8:00-9:20 开盘前。数据 = 多源消息池（东财7x24快讯 + 新浪7x24 + 新浪滚动 + 东财公告 + 美股/中概映射 + 昨日A股盘面）
// 目标：把全网隔夜消息明确归类为利好/利空，落到具体板块和股票（既报喜也报忧），结果存档 应用数据库 可回顾
//
// 与 premarketEngine / analyzeEngine 一致的原则：
//  1. 每次点击重新抓取实时数据（?fresh=时间戳 绕过网关缓存，fetch 加 cache:no-store）
//  2. 每次分析新建独立 AI 会话（不复用），避免历史上下文污染
//  3. 过程日志实时可见（抓取→会话→分析→存档→完成，按 entry_id 去重）
//  4. 数据源限流/缺失时如实呈现，宁缺毋滥

import { STOCK_SKILLS } from "../agent/skills";
import { client as bladeClient, FIXED_MODEL } from "../blade";
import { declareSessionApp } from "../agent/context";
import { dataClient } from "../data-client";

// ---------- 状态 ----------
export type IntelStage =
  | "idle"        // 空闲
  | "fetching"    // 抓取多源消息池
  | "auth"        // 连接/授权 Blade Agent
  | "creating"    // 创建会话
  | "analyzing"   // 大模型分析中
  | "saving"      // 存档到 Skill 库/数据库
  | "done"        // 完成
  | "error";      // 失败

export interface IntelStep {
  ts: number;
  text: string;
  kind: "info" | "tool" | "thinking" | "text" | "done" | "error";
}

export interface IntelState {
  stage: IntelStage;
  steps: IntelStep[];
  dataInfo: string;
  result: any | null;
  error: string | null;
  sessionId: string | null;
  savedId: string | null;
  history: any[];
  startedAt: number | null;
  elapsedMs: number;
}

let state: IntelState = {
  stage: "idle", steps: [], dataInfo: "", result: null,
  error: null, sessionId: null, savedId: null, history: [], startedAt: null, elapsedMs: 0,
};
const subs = new Set<() => void>();
let _client: any = null;

function emit() { subs.forEach((fn) => fn()); }
export function subscribeIntel(fn: () => void): () => void {
  subs.add(fn);
  return () => { subs.delete(fn); };
}
export function getIntelState(): IntelState { return state; }

function patch(p: Partial<IntelState>) {
  state = { ...state, ...p };
  emit();
}
function addStep(text: string, kind: IntelStep["kind"] = "info") {
  state = {
    ...state,
    steps: [...state.steps, { ts: Date.now(), text, kind }].slice(-120),
  };
  emit();
}

// ---------- 历史记录（存档可回顾） ----------
export async function loadIntelHistory(): Promise<any[]> {
  try {
    const list = await dataClient.collection("premarket_intels").getList<any>(1, 30, {
      sort: "-created_at",
    });
    return list.items || [];
  } catch (e: any) {
    return [];
  }
}

async function saveIntelResult(result: any, poolStats: any): Promise<string | null> {
  patch({ stage: "saving" });
  addStep("存档分析结果到 Skill 库数据库…", "info");
  try {
    const now = new Date();
    const body = {
      date: (result.date || now.toISOString().slice(0, 10)),
      created_at: now.toISOString(),
      pool_stats: JSON.stringify(poolStats || {}),
      report: JSON.stringify(result, null, 2),
      bull_sectors: JSON.stringify(result.bull_sectors || []),
      bear_sectors: JSON.stringify(result.bear_sectors || []),
      bull_stocks: JSON.stringify(result.bull_stocks || []),
      bear_stocks: JSON.stringify(result.bear_stocks || []),
      key_news: JSON.stringify(result.key_news || []),
      summary: result.summary || "",
      risks: JSON.stringify(result.risks || []),
      raw: JSON.stringify(result).slice(0, 4800),
    };
    const data = await dataClient.collection("premarket_intels").create(body);
    addStep("存档成功 ✓（可在下方「历史回顾」查看）", "done");
    return data.id || null;
  } catch (e: any) {
    addStep(`存档失败（不影响本次结果展示）：${e?.message || e}`, "error");
    return null;
  }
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

// ---------- 抓取多源消息池（每次点击重新抓取，绕过缓存） ----------
async function fetchIntelData() {
  const t0 = Date.now();
  const fresh = Date.now();
  const opts: RequestInit = { cache: "no-store" };
  addStep("全网搜索隔夜消息：东财7x24快讯 / 新浪7x24 / 新浪滚动 / 公司公告 / 美股中概映射 / 昨日A股盘面…", "info");
  const data = await fetch(`/api/gap-up/premarket/intel?fresh=${fresh}`, opts).then((r) => r.json());
  if (!data || data.error) {
    throw new Error(`消息池抓取失败：${data?.error || "无数据"}`);
  }
  const ms = Date.now() - t0;
  const ps = data.pool_stats || {};
  const us = data.us_indexes || [];
  const pct = (x: any) => (x && typeof x.pct === "number" ? `${x.pct >= 0 ? "+" : ""}${x.pct}%` : "—");
  const usDesc = us.length ? us.map((x: any) => `${x.name} ${pct(x)}`).join(" / ") : "无";
  addStep(`消息池就绪（${ms}ms）：东财7x24 ${ps.em_fast ?? 0} 条 · 新浪7x24 ${ps.sina_724 ?? 0} 条 · 新浪滚动 ${ps.sina_roll ?? 0} 条 · 公告 ${ps.announcements ?? 0} 条 · 利好 ${ps.bull ?? 0} / 利空 ${ps.bear ?? 0} · 带股票关联 ${ps.with_stock ?? 0} 条 · 美股 ${usDesc}`, "done");
  return { data, fetched_ms: ms, fetched_at: new Date().toLocaleTimeString("zh-CN", { hour12: false }) };
}

// ---------- 创建独立会话（注入 stock-intel Skill） ----------
async function getSession(client: any): Promise<any> {
  patch({ stage: "creating" });
  addStep("创建 AI 会话（注入 stock-intel 利好利空全景分析 Skill）…", "info");
  const skills = STOCK_SKILLS.map((s: any) => ({ ...s }));
  let chosenPrompt = skills.find((s: any) => s.name === "stock-intel")?.prompt || "";
  try {
    const list = await dataClient.collection("skills").getList<{ name: string; file_markdown?: string }>(1, 100, {});
    const updated = list.items.find((x: any) => x.name === "stock-intel" && x.file_markdown);
    if (updated) {
      chosenPrompt = updated.file_markdown;
      addStep(`已加载 Skill 库新版「stock-intel」`, "info");
    }
  } catch { /* Skill 库不可用时用内置默认 */ }
  const session = await client.sessions.create({
      config: { model: FIXED_MODEL },
    intent: "利好利空全景分析",
    skills: [{
      name: "myorg/stock-intel",
      files: [{ path: "SKILL.md", content: `# stock-intel\n\n${chosenPrompt}` }],
    }],
  });
  try {
    await declareSessionApp(session);
  } catch { /* 可选 */ }
  addStep("会话就绪 ✓（分析框架：stock-intel 利好利空全景分析）", "done");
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

// ---------- 发送并等待（带过程，最多 240s） ----------
async function sendAndWait(session: any, text: string): Promise<string> {
  if (typeof session.send !== "function") throw new Error("SDK 不支持直接发送");
  const ok = await sendAnalysisTask(session, text, "请完成本次利好利空全景分析。");
  if (!ok) {
    const st = session.getState?.();
    throw new Error(st?.errorMessage || "消息发送失败");
  }
  const t0 = Date.now();
  while (Date.now() - t0 < 360_000) {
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
  throw new Error("等待 AI 回复超时（360s）");
}

// ---------- 解析结果 ----------
function parseIntelResult(resp: string | any): any {
  if (typeof resp === "object" && resp !== null) return resp;
  const text = String(resp || "");
  // 1) 优先：完整 JSON 对象
  const m = text.match(/\{[\s\S]*\}/);
  if (m) {
    try {
      const parsed = JSON.parse(m[0]);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch { /* fallthrough */ }
  }
  // 2) 兼容：AI 可能输出 Markdown 报告（如 “## 二、利好板块 ### 1. 机器人/具身智能 - 驱动”），
  //    尝试提取结构化标题，避免结果全空。
  const extract = (head: string): any[] => {
    const lines = text.split(/\n+/).map((l) => l.trim()).filter(Boolean);
    const out: any[] = [];
    let inSec = false;
    for (const line of lines) {
      if (/^#{2,4}\s*/.test(line) && /利好板块|利空板块|利好个股|利空个股/.test(line)) {
        inSec = /利好板块|利空个股|利好个股|利空板块/.test(line);
        if (line.includes(head)) inSec = true;
        continue;
      }
      if (inSec) {
        const hm = line.match(/^#{2,4}\s*(\d+[.、]?)\s*(.+)$/);
        if (hm) {
          out.push({ name: hm[2].replace(/[（(].*?[)）]/, "").trim(), drivers: [], heat: 60 });
          continue;
        }
        if (out.length && (line.startsWith("-") || line.startsWith("•") || line.startsWith("*") || line.startsWith("强度"))) {
          const clean = line.replace(/^[-•*\s]+/, "").trim();
          const last = out[out.length - 1];
          if (/强度|heat|驱动|催化|逻辑|风险/.test(clean)) {
            const hm2 = clean.match(/(\d{1,3})/);
            if (hm2 && /强度|heat/.test(clean)) last.heat = Math.min(100, Math.max(0, parseInt(hm2[1], 10)));
            else if (last.drivers) last.drivers.push(clean.slice(0, 80));
          } else if (last.drivers) last.drivers.push(clean.slice(0, 80));
          continue;
        }
        // 非列表行（如 ### 2. …）也当作新条目
        if (out.length === 0 && line.length > 2) {
          out.push({ name: line.replace(/[#\d.、\s]+/, "").slice(0, 30), drivers: [], heat: 50 });
        }
      }
    }
    return out;
  };
  const bullSectors = extract("利好板块");
  const bearSectors = extract("利空板块");
  // summary 用全文（截断 1500）
  return {
    summary: text.replace(/\n{2,}/g, "\n").slice(0, 1500),
    bull_sectors: bullSectors.length ? bullSectors : [],
    bear_sectors: bearSectors.length ? bearSectors : [],
    bull_stocks: [],
    bear_stocks: [],
    key_news: [],
    risks: [],
  };
}

// ---------- 主入口：一键利好利空全景分析 ----------
export async function runIntelAnalysis(): Promise<any> {
  if (state.stage === "fetching" || state.stage === "creating" || state.stage === "analyzing" || state.stage === "saving" || state.stage === "auth") {
    return state.result;
  }
  _seenEntries.clear();
  state = {
    stage: "idle", steps: [], dataInfo: "", result: null,
    error: null, sessionId: null, savedId: null, history: state.history,
    startedAt: Date.now(), elapsedMs: 0,
  };
  emit();
  addStep("开始利好利空全景分析…", "info");

  try {
    // 0) 客户端就绪
    const client = _client;
    if (!client) {
      const c = bladeClient;
      if (!c) throw new Error("Blade Agent 未就绪，请先打开 AI 助手面板完成连接");
      _client = c;
    }

    // 1) 抓多源消息池
    patch({ stage: "fetching" });
    const { data } = await fetchIntelData();
    const ps = data.pool_stats || {};
    patch({ dataInfo: `消息池：东财7x24 ${ps.em_fast ?? 0} 条 · 新浪 ${(ps.sina_724 ?? 0) + (ps.sina_roll ?? 0)} 条 · 公告 ${ps.announcements ?? 0} 条 · 利好 ${ps.bull ?? 0} / 利空 ${ps.bear ?? 0}` });

    // 2) 授权
    await ensureAuth(_client);

    // 3) 创建会话
    const session = await getSession(_client);
    patch({ sessionId: session.sessionId, stage: "analyzing" });
    attachProcessListener(session);

    // 4) 组装 prompt（多源消息池全量给 LLM）
    const em = data.em_fast_news || [];
    const on = data.overnight_news || [];
    const sr = data.sina_roll_news || [];
    const ann = data.announcements || [];
    const usW = data.us_watch || {};
    const hk = data.hk_close || {};
    const apc = data.a_prev_close || {};
    const m = apc.market || {};
    const pct = (x: any) => (x && typeof x.pct === "number" ? `${x.pct >= 0 ? "+" : ""}${x.pct}%` : "—");
    const newsList = [
      ...em.map((x: any) => ({ source: "东财7x24", time: `${x.date} ${x.time}`, text: x.text, tone: x.tone, importance: x.importance, stocks: x.stocks, sectors: x.sectors, mapped_sectors: x.mapped_sectors, is_major: x.is_major, event_type: x.event_type, company_entities: x.company_entities, evidence_terms: x.evidence_terms })),
      ...on.map((x: any) => ({ source: "新浪7x24", time: `${x.date} ${x.time}`, title: x.title, text: x.text, tag: x.tag, tone: x.tone, importance: x.importance, stocks: x.stocks, mapped_sectors: x.mapped_sectors, is_major: x.is_major, event_type: x.event_type, company_entities: x.company_entities, evidence_terms: x.evidence_terms })),
      ...sr.map((x: any) => ({ source: "新浪滚动", time: `${x.date} ${x.time}`, title: x.title, text: x.text, tone: x.tone, importance: x.importance, stocks: x.stocks, mapped_sectors: x.mapped_sectors, is_major: x.is_major, event_type: x.event_type, company_entities: x.company_entities, evidence_terms: x.evidence_terms })),
      ...ann.map((x: any) => ({ source: "东财公告", time: x.time, title: x.title, text: x.text || x.title, code: x.code, codes: x.codes, name: x.name, names: x.names, tone: x.tone, importance: x.importance, is_major: x.is_major, event_type: x.event_type, mapped_sectors: x.mapped_sectors, impact_sectors: x.impact_sectors, evidence_terms: x.evidence_terms })),
    ];
    // 重大事件和高重要度消息优先，再按时间倒序；避免普通快讯挤掉业绩/订单公告。
    const cleanNews = newsList
      .filter((x: any) => x.text && !x.text.startsWith("["))
      .sort((a: any, b: any) => (Number(b.is_major) - Number(a.is_major)) || ((b.importance || 0) - (a.importance || 0)) || (b.time || "").localeCompare(a.time || ""));

    const userMsg = JSON.stringify({
      task: "这是全新的利好利空全景分析任务，仅依据本次提供的 em_fast_news / overnight_news / sina_roll_news / announcements / us_indexes / us_watch / hk_close / a_prev_close / pool_stats 数据独立判断，不要参考或沿用任何历史对话结论。分析目标：把全网隔夜消息逐条判定利好/利空并落到具体板块和股票，既报喜也报忧，输出利好板块/利空板块/利好个股/利空个股双清单。宁缺毋滥：无明确利好/利空不硬凑。\n【输出格式硬性要求】必须严格输出一个合法的 JSON 对象（不要输出 Markdown、不要用代码块包裹），字段：{date, time, pool_summary, bull_sectors:[{name,heat,drivers:[],stocks:[]}], bear_sectors:[{name,heat,drivers:[],stocks:[]}], bull_stocks:[{code?,name,sector,catalyst,logic,risk}], bear_stocks:[{code?,name,sector,catalyst,logic,risk}], key_news:[{direction,source,title,target}], risks:[], summary}。\n高效研判要求：①news_pool 每条已预标 tone（利好/利空/中性）和 importance，先按 major_events（重大公司事件/财报/指引/订单）优先，再按 importance 高 + 有股票关联的消息研判；重大事件不得因 tone 或股票关联字段缺失而跳过，中性/低价值普通消息才可略过；②同一主题的多条消息合并为一条驱动；③只输出关键结论，不要逐条复述消息。",
      fetched_at: data.fetched_at,
      pool_stats: ps,
      major_events: (data.major_events || []).slice(0, 20),
      news_pool: cleanNews.slice(0, 150),   // 全量消息池（含预标 tone），控制条数避免 AI 超时
      announcements: (ann || []).slice(0, 50).map((x: any) => ({
        code: x.code, codes: x.codes, name: x.name, names: x.names, title: x.title, text: x.text, category: x.category,
        tone: x.tone, importance: x.importance, time: x.time, is_major: x.is_major, event_type: x.event_type,
        impact_sectors: x.impact_sectors, mapped_sectors: x.mapped_sectors, evidence_terms: x.evidence_terms,
      })),
      us_indexes: (data.us_indexes || []).map((x: any) => ({ name: x.name, last: x.last, pct: x.pct })),
      us_watch: {
        tech: (usW.tech || []).map((x: any) => ({ name: x.name, pct: x.pct, cn_sector: x.cn_sector })),
        cn: (usW.cn || []).map((x: any) => ({ name: x.name, pct: x.pct, cn_sector: x.cn_sector })),
        big_movers: (usW.big_movers || []).map((x: any) => ({ name: x.name, pct: x.pct, cn_sector: x.cn_sector })),
      },
      hk_close: {
        indexes: (hk.indexes || []).map((x: any) => ({ name: x.name, last: x.last, pct: x.pct })),
        stocks: (hk.stocks || []).map((x: any) => ({ name: x.name, pct: x.pct, cn_sector: x.cn_sector })),
      },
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

    addStep("大模型逐条研判全网消息，输出利好/利空双清单…", "info");
    const resp = await sendAndWait(session, userMsg);
    const parsed = parseIntelResult(resp);
    const result = { ...parsed, raw: typeof resp === "string" ? resp : JSON.stringify(resp) };

    // 5) 存档到数据库（可回顾）
    const savedId = await saveIntelResult(result, ps);
    const history = await loadIntelHistory();

    patch({
      stage: "done",
      result,
      savedId,
      history,
      elapsedMs: Date.now() - (state.startedAt || Date.now()),
    });
    addStep("✅ 利好利空全景分析完成", "done");
    return result;
  } catch (e: any) {
    patch({ stage: "error", error: e?.message || String(e) });
    addStep(`❌ ${e?.message || String(e)}`, "error");
    throw e;
  }
}

// ---------- 供 UI 调用的工具 ----------
export function resetIntel() {
  patch({ stage: "idle", steps: [], result: null, error: null, savedId: null });
}
