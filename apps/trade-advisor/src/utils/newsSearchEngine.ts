import { sendAnalysisTask } from "../agent/analysis-request";
// 消息面定向搜索引擎（模块级单例）
// 场景：盘前/盘中，输入股票或板块关键词，点击后实时抓取东财7x24快讯（本地按关键词过滤），
//       注入 stock-intel Skill 调大模型研判消息面对应板块/股票的利好利空（输出双清单），存档可回顾。
// 与 intelEngine 完全同构：实时抓取(?fresh=) + 独立 AI 会话 + 过程日志按 entry_id 去重 + 双清单解析。

import { STOCK_SKILLS } from "../agent/skills";
import { client as bladeClient, FIXED_MODEL } from "../blade";
import { declareSessionApp } from "../agent/context";
import { dataClient } from "../data-client";

// ---------- 状态 ----------
export type NewsSearchStage =
  | "idle"        // 空闲
  | "fetching"    // 抓取并过滤实时快讯
  | "auth"        // 连接/授权 Blade Agent
  | "creating"    // 创建会话
  | "analyzing"   // 大模型分析中
  | "saving"      // 存档到 Skill 库/数据库
  | "done"        // 完成
  | "error";      // 失败

export interface NewsSearchStep {
  ts: number;
  text: string;
  kind: "info" | "tool" | "thinking" | "text" | "done" | "error";
}

export interface NewsSearchState {
  stage: NewsSearchStage;
  steps: NewsSearchStep[];
  dataInfo: string;
  result: any | null;
  error: string | null;
  sessionId: string | null;
  savedId: string | null;
  history: any[];
  startedAt: number | null;
  elapsedMs: number;
  keyword: string;          // 当前搜索关键词
}

let state: NewsSearchState = {
  stage: "idle", steps: [], dataInfo: "", result: null,
  error: null, sessionId: null, savedId: null, history: [], startedAt: null, elapsedMs: 0, keyword: "",
};
const subs = new Set<() => void>();
let _client: any = null;

function emit() { subs.forEach((fn) => fn()); }
export function subscribeNewsSearch(fn: () => void): () => void {
  subs.add(fn);
  return () => { subs.delete(fn); };
}
export function getNewsSearchState(): NewsSearchState { return state; }

function patch(p: Partial<NewsSearchState>) {
  state = { ...state, ...p };
  emit();
}
function addStep(text: string, kind: NewsSearchStep["kind"] = "info") {
  state = {
    ...state,
    steps: [...state.steps, { ts: Date.now(), text, kind }].slice(-120),
  };
  emit();
}

// ---------- 历史记录（按关键词过滤，存档可回顾） ----------
export async function loadNewsSearchHistory(keyword?: string): Promise<any[]> {
  try {
    const q = keyword ? `keyword="${keyword}"` : "";
    const list = await dataClient.collection("premarket_intels").getList<any>(1, 20, {
      sort: "-created_at",
      ...(q ? { filter: q } : {}),
    });
    return list.items || [];
  } catch (e: any) {
    return [];
  }
}

async function saveNewsSearchResult(result: any, kw: string, poolStats: any): Promise<string | null> {
  patch({ stage: "saving" });
  addStep("存档分析结果到 Skill 库数据库…", "info");
  try {
    const now = new Date();
    const body = {
      date: (result.date || now.toISOString().slice(0, 10)),
      created_at: now.toISOString(),
      keyword: kw || "",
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

// ---------- 抓取并过滤实时快讯（每次点击重新抓取，绕过缓存） ----------
async function fetchSearchData(keyword: string) {
  const t0 = Date.now();
  const fresh = Date.now();
  const opts: RequestInit = { cache: "no-store" };
  addStep(`实时抓取东财7x24、新浪7x24、新浪滚动和公司公告，按「${keyword}」过滤…`, "info");
  const url = `/api/gap-up/news-search?keyword=${encodeURIComponent(keyword)}&fresh=${fresh}&limit=60`;
  const data = await fetch(url, opts).then((r) => r.json());
  if (!data || data.error) {
    throw new Error(`消息搜索失败：${data?.error || "无数据"}`);
  }
  const ms = Date.now() - t0;
  const items = data.items || [];
  const bull = items.filter((x: any) => x.tone === "利好").length;
  const bear = items.filter((x: any) => x.tone === "利空").length;
  const withStock = items.filter((x: any) => (x.stocks || []).length > 0).length;
  const sourceStats = data.source_stats || {};
  const sourceText = Object.entries(sourceStats).map(([k, v]: any) => `${k} ${v.matched ?? 0}/${v.scanned ?? 0}`).join(" · ");
  addStep(`命中 ${items.length} 条多源消息（${ms}ms）：利好 ${bull} · 利空 ${bear} · 带股票关联 ${withStock} · ${sourceText || `扫描总量 ${data.total ?? "—"}`}`, "done");
  return { data, fetched_ms: ms, fetched_at: new Date().toLocaleTimeString("zh-CN", { hour12: false }) };
}

// ---------- 创建独立会话（注入 stock-intel Skill，聚焦关键词） ----------
async function getSession(client: any, keyword: string): Promise<any> {
  patch({ stage: "creating" });
  addStep(`创建 AI 会话（注入 stock-intel 利好利空研判 Skill，聚焦「${keyword}」）…`, "info");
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
    intent: `消息面搜索分析：${keyword}`,
    skills: [{
      name: "myorg/stock-intel",
      files: [{ path: "SKILL.md", content: `# stock-intel\n\n${chosenPrompt}` }],
    }],
  });
  try {
    await declareSessionApp(session);
  } catch { /* 可选 */ }
  addStep("会话就绪 ✓（分析框架：stock-intel 利好利空研判）", "done");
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

// ---------- 发送并等待（带过程，最多 360s） ----------
async function sendAndWait(session: any, text: string): Promise<string> {
  if (typeof session.send !== "function") throw new Error("SDK 不支持直接发送");
  const ok = await sendAnalysisTask(session, text, "请完成本次关键词消息研判。");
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

// ---------- 解析结果（复用 intel 双清单结构，补充关键词上下文） ----------
function parseResult(resp: string | any): any {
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
  // 2) 兼容：AI 可能输出 Markdown 报告，尝试提取结构化标题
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
        if (out.length === 0 && line.length > 2) {
          out.push({ name: line.replace(/[#\d.、\s]+/, "").slice(0, 30), drivers: [], heat: 50 });
        }
      }
    }
    return out;
  };
  return {
    summary: text.replace(/\n{2,}/g, "\n").slice(0, 1500),
    bull_sectors: extract("利好板块"),
    bear_sectors: extract("利空板块"),
    bull_stocks: [],
    bear_stocks: [],
    key_news: [],
    risks: [],
  };
}

// ---------- 主入口：消息面定向搜索分析 ----------
export async function runNewsSearchAnalysis(keyword: string): Promise<any> {
  const kw = (keyword || "").trim();
  if (!kw) throw new Error("请输入搜索关键词（股票名/代码/板块/热点主题）");
  if (state.stage === "fetching" || state.stage === "creating" || state.stage === "analyzing" || state.stage === "saving" || state.stage === "auth") {
    return state.result;
  }
  _seenEntries.clear();
  state = {
    stage: "idle", steps: [], dataInfo: "", result: null,
    error: null, sessionId: null, savedId: null, history: state.history,
    startedAt: Date.now(), elapsedMs: 0, keyword: kw,
  };
  emit();
  addStep(`开始消息面搜索分析：${kw}…`, "info");

  try {
    // 0) 客户端就绪
    const client = _client;
    if (!client) {
      const c = bladeClient;
      if (!c) throw new Error("Blade Agent 未就绪，请先打开 AI 助手面板完成连接");
      _client = c;
    }

    // 1) 抓取并过滤实时快讯
    patch({ stage: "fetching" });
    const { data } = await fetchSearchData(kw);
    const items = data.items || [];
    const bull = items.filter((x: any) => x.tone === "利好").length;
    const bear = items.filter((x: any) => x.tone === "利空").length;
    patch({ dataInfo: `关键词「${kw}」：命中 ${items.length} 条实时快讯 · 利好 ${bull} / 利空 ${bear} · 带股票关联 ${items.filter((x: any) => (x.stocks || []).length).length} 条` });

    if (items.length === 0) {
      patch({ stage: "done", result: {
        date: new Date().toISOString().slice(0, 10),
        time: new Date().toLocaleTimeString("zh-CN", { hour12: false }).slice(0, 5),
        pool_summary: `关键词「${kw}」在最近几天东财7x24快讯中无命中`,
        bull_sectors: [], bear_sectors: [], bull_stocks: [], bear_stocks: [],
        key_news: [], risks: [], summary: `「${kw}」暂无相关快讯，宁缺毋滥。`,
      } });
      addStep(`「${kw}」在最近几天快讯中无命中，返回空结果`, "done");
      return state.result;
    }

    // 2) 授权
    await ensureAuth(_client);

    // 3) 创建会话
    const session = await getSession(_client, kw);
    patch({ sessionId: session.sessionId, stage: "analyzing" });
    attachProcessListener(session);

    // 4) 组装 prompt（命中的快讯全量给 LLM，聚焦关键词）
    const userMsg = JSON.stringify({
      task: `这是针对「${kw}」的消息面定向研判任务，仅依据本次提供的 matched_news 数据独立判断，不要参考或沿用任何历史对话结论。` +
        `分析目标：围绕「${kw}」（可能是股票/板块/热点主题）实时抓取的东财7x24快讯，逐条判定利好/利空并落到具体板块和股票，输出利好板块/利空板块/利好个股/利空个股双清单。` +
        `聚焦原则：只分析与本关键词相关的方向；快讯中 tone 已预标利好/利空/中性 + importance，优先研判 importance 高 + 带股票关联的消息；同一主题多条消息合并为一条驱动；` +
        `中性/低价值消息跳过不必逐一分析；只输出关键结论，不要逐条复述消息。宁缺毋滥：无明确利好/利空不硬凑。\n` +
        `【输出格式硬性要求】必须严格输出一个合法的 JSON 对象（不要输出 Markdown、不要用代码块包裹），字段：` +
        `{date, time, pool_summary, bull_sectors:[{name,heat,drivers:[],stocks:[]}], bear_sectors:[{name,heat,drivers:[],stocks:[]}], ` +
        `bull_stocks:[{code?,name,sector,catalyst,logic,risk}], bear_stocks:[{code?,name,sector,catalyst,logic,risk}], ` +
        `key_news:[{direction,source,title,target}], risks:[], summary}` +
        `。股票代码只能写 matched_news 中真实出现的（stocks 字段），写不出真实代码就不写 code 只写名称并标注"代表股"。`,
      keyword: kw,
      fetched_at: data.fetched_at,
      matched_news: items.map((x: any) => ({
        source: x.source, source_key: x.source_key, time: `${x.date || ""} ${x.time || ""}`.trim(), title: x.title, text: x.text,
        tone: x.tone, importance: x.importance, stocks: x.stocks || x.codes, sectors: x.sectors,
        mapped_sectors: x.mapped_sectors, is_major: x.is_major, event_type: x.event_type,
        matched_by: x.matched_by, evidence_terms: x.evidence_terms,
      })),
    }, null, 2);

    addStep("大模型逐条研判命中快讯，输出利好/利空双清单…", "info");
    const resp = await sendAndWait(session, userMsg);
    const parsed = parseResult(resp);
    const result = {
      ...parsed,
      raw: typeof resp === "string" ? resp : JSON.stringify(resp),
      matched_news: items.map((x: any) => ({
        source: x.source, source_key: x.source_key, time: `${x.date || ""} ${x.time || ""}`.trim(), title: x.title, text: x.text,
        tone: x.tone, importance: x.importance, stocks: x.stocks || x.codes, sectors: x.sectors,
        mapped_sectors: x.mapped_sectors, is_major: x.is_major, event_type: x.event_type,
        matched_by: x.matched_by, evidence_terms: x.evidence_terms,
      })),
    };

    // 5) 存档到数据库（可回顾）
    const savedId = await saveNewsSearchResult(result, kw, {
      keyword: kw, matched: items.length,
      bull: bull, bear: bear, with_stock: items.filter((x: any) => (x.stocks || []).length).length,
    });
    const history = await loadNewsSearchHistory(kw);

    patch({
      stage: "done",
      result,
      savedId,
      history,
      elapsedMs: Date.now() - (state.startedAt || Date.now()),
    });
    addStep(`✅ 「${kw}」消息面分析完成`, "done");
    return result;
  } catch (e: any) {
    patch({ stage: "error", error: e?.message || String(e) });
    addStep(`❌ ${e?.message || String(e)}`, "error");
    throw e;
  }
}

// ---------- 供 UI 调用的工具 ----------
export function resetNewsSearch() {
  patch({ stage: "idle", steps: [], result: null, error: null, savedId: null });
}
