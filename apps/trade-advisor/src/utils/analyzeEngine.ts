import { sendAnalysisTask } from "../agent/analysis-request";
// 全局分析引擎（模块级单例）
// 解决三个问题：
//  1. 切页面分析不中断：分析不挂在组件生命周期上，模块级持有状态
//  2. 过程可见：subscribe 实时推送（工具调用/思考/流式状态）给 UI
//  3. 授权缓存：token 缓存，减少重复授权等待
//
// 注意：每次分析都会新建独立会话（不复用），避免上一轮的市场快照/推荐结果
// 残留在多轮上下文里影响本次判断（导致多次点击结果漂移）。

import { STOCK_SKILLS } from "../agent/skills";
import { client as bladeClient, FIXED_MODEL } from "../blade";
import { declareSessionApp } from "../agent/context";
import { dataClient } from "../data-client";
import { applyInterpretation, authorizeInterpretation, interpretationError } from "./interpretation";
import { reload, saveToReview } from "../store";

// ---------- 状态 ----------
export type AnalyzeStage =
  | "idle"        // 空闲
  | "fetching"    // 抓取实时行情
  | "auth"        // 连接/授权 Blade Agent
  | "creating"    // 创建会话
  | "analyzing"   // 大模型分析中
  | "done"        // 完成
  | "error";      // 失败

export interface ProcessStep {
  ts: number;
  text: string;
  kind: "info" | "tool" | "thinking" | "text" | "done" | "error";
}

export interface AnalyzeState {
  interpreting?: boolean;
  stage: AnalyzeStage;
  steps: ProcessStep[];       // 过程日志（实时）
  dataInfo: string;           // 行情快照摘要
  result: any | null;         // 最终结果
  error: string | null;
  sessionId: string | null;
  startedAt: number | null;
  elapsedMs: number;
}

let state: AnalyzeState = {
  stage: "idle", steps: [], dataInfo: "", result: null,
  error: null, sessionId: null, startedAt: null, elapsedMs: 0,
};
const subs = new Set<() => void>();
let _client: any = null;
let _session: any = null;      // 当前分析使用的会话（每次分析新建，不复用）
let _sessionBusy = false;      // 会话是否忙（避免并发 send）
// 同一选择条件短时间内重跑复用同一份完整数据快照，避免重复抓取造成输入漂移。
// 超过有效期后自动重新抓取，仍保留获取最新行情的语义。
const ANALYSIS_SNAPSHOT_TTL_MS = 90_000;
let _analysisSnapshot: { key: string; at: number; data: any } | null = null;

function emit() { subs.forEach((fn) => fn()); }
export function subscribeAnalyze(fn: () => void): () => void {
  subs.add(fn);
  return () => { subs.delete(fn); };
}
export function getAnalyzeState(): AnalyzeState { return state; }

function patch(p: Partial<AnalyzeState>) {
  state = { ...state, ...p };
  emit();
}
function addStep(text: string, kind: ProcessStep["kind"] = "info") {
  state = {
    ...state,
    steps: [...state.steps, { ts: Date.now(), text, kind }].slice(-100),
  };
  emit();
}

// ---------- 抓取实时行情（每次点击重新抓取，绕过缓存） ----------
// 2026-08-19 升级：对所选板块【全成分】逐只分析（后端规则引擎扫描全部，预筛 shortlist 附完整技术面+尾盘），
// 不再截断为涨幅榜前 20 + 超跌前 5 的 22 只。
async function fetchOvernightRisk(fresh: number, opts: RequestInit) {
  const result: any = { level: "LOW", warning: "暂未从本次实时消息池发现明确的当夜重大事件；仍存在常规隔夜信息风险。", events: [], sources: [], checked_at: new Date().toISOString() };
  try {
    const response = await fetch(`/api/gap-up/overnight-risk?fresh=${fresh}`, opts);
    if (!response.ok) throw new Error(`隔夜消息检查失败（HTTP ${response.status}）`);
    const data = await response.json();
    const rows: any[] = [];
    for (const key of ["em_fast_news", "overnight_news", "sina_roll_news", "announcements"]) {
      for (const item of (Array.isArray(data?.[key]) ? data[key] : [])) if (item && !item.error) rows.push({ ...item, source: item.source || key });
    }
    result.major_events = Array.isArray(data?.major_events) ? data.major_events : [];
    result.sources = ["em_fast_news", "overnight_news", "sina_roll_news", "announcements"].map((name) => ({
      name, available: Array.isArray(data?.[name]) && data[name].length > 0, count: Array.isArray(data?.[name]) ? data[name].length : 0,
    }));
    const macro = /美联储|联储|利率决议|加息|降息|央行|非农|CPI|PCE|就业数据|通胀|关税|贸易谈判|谈判结果|制裁|地缘|战争|停火|OPEC|重要经济数据|财政部|国务院|重大政策|法院裁决|监管决定/i;
    const companyEvent = /财报|年报|半年报|季报|业绩预告|业绩快报|业绩指引|营收|净利润|每股收益|EPS|earnings|revenue|guidance|outlook|forecast|订单|中标|重大合同|客户定点|design win|backlog|出货|交付|量产|新品发布|技术突破|客户验证|GPU|AI accelerator|HBM|Blackwell|Vera Rubin/i;
    const pending = /今晚|今夜|凌晨|北京时间|盘后|收盘后|将公布|即将公布|待公布|结果出炉|发布结果|公布结果|会议|决议/i;
    const high = /美联储|利率决议|加息|降息|央行|非农|CPI|PCE|关税|贸易谈判|谈判结果|制裁|战争|停火|OPEC|重要经济数据|重大政策|法院裁决|监管决定|财报|年报|半年报|业绩指引|earnings|guidance|outlook|重大合同|中标|客户定点|design win|技术突破|量产|GPU|HBM|Blackwell|Vera Rubin/i;
    const seen = new Set<string>();
    for (const item of rows) {
      const title = String(item.title || item.text || item.content || item.notice || "").replace(/\s+/g, " ").trim();
      const isMajorCompany = item.is_major === true || companyEvent.test(title);
      if (!title || (!macro.test(title) && !isMajorCompany)) continue;
      const key = title.slice(0, 120);
      if (seen.has(key)) continue;
      seen.add(key);
      result.events.push({ title: title.slice(0, 180), source: String(item.source || "消息池"), time: item.time || item.date || "", pending: pending.test(title), importance: (item.is_major || high.test(title)) ? "HIGH" : "MEDIUM", event_type: item.event_type || (isMajorCompany ? "公司重大事件" : "宏观/政策事件"), direction: item.tone || item.direction || "中性", impact_sectors: item.mapped_sectors || item.impact_sectors || [], stocks: item.stocks || item.codes || [] });
    }
    result.events = result.events.slice(0, 8);
    const pendingHigh = result.events.some((e: any) => e.pending && e.importance === "HIGH");
    const anyHigh = result.events.some((e: any) => e.importance === "HIGH");
    if (pendingHigh) { result.level = "HIGH"; result.warning = "⚠ 当夜存在已被实时消息池提及的高影响事件/结果不确定性，慎重买股过夜；如无明确对冲方案，建议降低仓位或放弃隔夜。"; }
    else if (anyHigh) { result.level = "MEDIUM"; result.warning = "⚠ 实时消息池出现高影响宏观/外围事件线索，但未确认其一定在今晚公布；慎重买股过夜，等待事件时间和结果进一步确认。"; }
    else if (result.events.length) { result.level = "MEDIUM"; result.warning = "⚠ 实时消息池出现可能影响隔夜情绪的宏观/政策线索，慎重买股过夜。"; }
    if (!rows.length || result.sources.some((x: any) => !x.available)) result.warning += " 消息源存在缺失，检索并非全覆盖。";
  } catch (e: any) {
    result.level = "UNKNOWN";
    result.warning = "⚠ 隔夜重大事件检索失败，消息面无法完整确认；在风险未核实前慎重买股过夜。";
    result.error = e?.message || String(e);
  }
  return result;
}

async function fetchGapData(selectedSectors: string[]) {
  const t0 = Date.now();
  const snapshotKey = JSON.stringify([...selectedSectors].sort());
  // 首次分析或快照过期才重新抓取；同一轮所有接口共享这个 fresh 标识。
  const fresh = Date.now();
  const opts: RequestInit = { cache: "no-store" };
  const j = async (p: Promise<Response>) => {
    const r = await p;
    if (!r.ok) {
      const body = await r.json().catch(() => null);
      throw new Error(typeof body?.error === "string" ? body.error : `请求失败（HTTP ${r.status}），请稍后重试`);
    }
    return r.json();
  };
  addStep("抓取实时行情：全市场涨幅榜 / 板块资金 / 大盘情绪 / 消息快讯…", "info");
  addStep("全网核查当夜重大事件：美联储/利率/关税谈判/重要数据/公司业绩等…", "info");
  const optional = (request: Promise<any>, label: string, empty: any) => request.catch(() => { addStep(`${label}数据不足，仅影响对应维度`, "info"); return empty; });
  const [market, sectorFlow, news, gainers, overnightRisk] = await Promise.all([
    optional(j(fetch(`/api/gap-up/market-temp?fresh=${fresh}`, opts)), "市场参考", {}),
    optional(j(fetch(`/api/gap-up/sector-flow?fresh=${fresh}`, opts)), "行业资金", []),
    optional(j(fetch(`/api/gap-up/news?fresh=${fresh}`, opts)), "新闻", []),
    optional(j(fetch(`/api/gap-up/gainers?fresh=${fresh}`, opts)), "排行参考", []),
    fetchOvernightRisk(fresh, opts),
  ]);
  addStep(`隔夜事件筛查完成：${overnightRisk.level} · ${overnightRisk.events?.length || 0} 条相关线索`, overnightRisk.level === "HIGH" ? "error" : "done");

  // 全量板块分析：后端对选中板块全成分逐只算技术面（均线/MACD/KDJ/量比/换手/筹码/支撑压力/超跌）
  // 规则引擎按五层逻辑硬指标评分预筛出 shortlist（附完整 tech + 尾盘分时），其余全部有评分摘要
  // 2026-08-20 升级：后端新增确定性 decision_picks（base_gap_prob 规则裁决结果），前端直接采用，
  //    LLM 只做 ±llm_adjust_max 的微调解释——相同数据快照下推荐结果完全一致。
  let pool: any[] = [];
  let decisionPicks: any[] = [];
  let decisionMeta: any = { enabled: false, llm_adjust_max: 3, min_gap: 80, count: 0 };
  let matchedSectors: any[] = [];
  let poolStats: any = {};
  // 严格板块门控：没有用户选择时绝不调用空 names（后端会回退全市场），也不做全市场补充。
  // 只有用户明确选择的板块才进入规则引擎；候选数量不足时宁可少选，不跨板块补足。
  if (!selectedSectors.length) {
    addStep("未选择板块：跳过板块分析和选股，不回退全市场", "info");
  } else {
    const label = `${selectedSectors.join("、")} 全部成分股逐只拉技术面`;
    addStep(`全量板块分析：${label}…（行业较多时需要更长时间，请等待）`, "info");
    const qs = `names=${encodeURIComponent(selectedSectors.join(","))}`;
    const job = await j(fetch(`/api/gap-up/pool-analyze?${qs}&fresh=${fresh}&async=1`, opts));
    if (!job.job_id) throw new Error("未能启动行业分析，请重试");
    let pa: any;
    const deadline = Date.now() + 15 * 60 * 1000;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      const progress = await j(fetch(`/api/gap-up/analysis-jobs/${job.job_id}`, opts));
      if (progress.status === "failed") throw new Error(progress.error || "行业分析失败");
      if (progress.status === "done") { pa = progress.result; break; }
    }
    if (!pa) throw new Error("行业分析耗时过长，请减少所选行业后重试");
    if (pa?.data_insufficient) throw new Error(pa.reason || "候选数据不足，请重试");
    if (pa && Array.isArray(pa.shortlist)) {
      pool = pa.shortlist;
      matchedSectors = pa.sectors || [];
      if (Array.isArray(pa.decision_picks)) decisionPicks = pa.decision_picks;
      if (pa.decision) decisionMeta = { ...decisionMeta, ...pa.decision };
      poolStats = {
        total: pa.total, bj_excluded: pa.bj_excluded,
        kline_missing: pa.kline_missing, analyzed: pa.analyzed,
        shortlist_count: pa.shortlist_count, score_threshold: pa.score_threshold,
        sector_mismatch_excluded: pa.sector_mismatch_excluded, sector_confirmation: pa.sector_confirmation,
        market_regime: pa.market_regime || "rotation",
        market_regime_desc: pa.market_regime_desc || "",
        market_env_score: pa.market_env_score || null,             // 三层条件概率第一层（含北向资金+商品期货）
        sector_rotation_score: pa.sector_rotation_score || null,    // 三层条件概率第二层（含概念板块资金流）
        northbound_flow: pa.northbound_flow || null,                // 2026-09-11 北向资金
        dragon_tiger: pa.dragon_tiger || null,                      // 2026-09-11 龙虎榜
        commodities: pa.commodities || null,                        // 2026-09-11 商品期货/美债/美元
        concept_flow: pa.concept_flow || null,                      // 2026-09-11 概念板块资金流
        analysis_date: pa.analysis_date, membership: pa.membership || [], coverage: pa.coverage,
        rate_environment: pa.rate_environment || null,                 // 2026-09-13 v73 利率/流动性环境（压力型）
      };
      addStep(`候选分析完成：实际取得 ${pa.total} 只（${(pa.membership || []).some((m: any) => !m.complete) ? "名单部分覆盖" : "名单完整"}；北交所 ${pa.bj_excluded}，K线缺失 ${pa.kline_missing}，分析 ${pa.analyzed}）→ 预筛 ${pa.shortlist_count} 只`, "done");
    } else {
      addStep("⚠ 所选板块分析接口异常：不回退其他板块候选", "error");
    }
  }

  // 不再把全市场涨幅榜补入候选池：避免未选板块股票混入分析和推荐。
  const poolBrief = pool;

  const ms = Date.now() - t0;
  addStep(`行情抓取完成（${ms}ms）：候选 ${poolBrief.length} 只 · 涨停 ${market.limit_up_count} 家(情绪参考) · 趋势 ${market.index_trend}`, "done");
  const snapshot = {
    market, gainers: Array.isArray(gainers) ? gainers : [],
    sector_flow: Array.isArray(sectorFlow) ? sectorFlow : [],
    news: Array.isArray(news) ? news : [],
    overnight_risk: overnightRisk,
    major_events: overnightRisk.major_events || [],
    pool: poolBrief, poolStats, matchedSectors,
    decisionPicks, decisionMeta,
    fetched_ms: ms,
    fetched_at: new Date().toLocaleTimeString("zh-CN", { hour12: false }),
  };
  _analysisSnapshot = { key: snapshotKey, at: Date.now(), data: snapshot };
  return snapshot;
}

// ---------- 创建独立会话（每次分析新建，隔离上下文） ----------
// 注入的分析 Skill 优先用所选 Skill 在库里的最新版（自动复盘一键应用改进后立即生效），
// 无记录时回退内置默认（skills.ts）。
// skillId: 推荐页选择的 Skill 名（如 stock-gap-up）；不传时用内置 stock-gap-up
async function buildSkillsToInject(skillId?: string | null): Promise<{ skills: any[]; injectedName: string }> {
  const skills = STOCK_SKILLS.map((s: any) => ({ ...s }));
  const chosen = skillId || SKILL_DEFAULT_NAME;
  // 内置 skill 里找到所选 Skill 的位置，把它的 prompt 换成库里最新版
  const idx = skills.findIndex((s: any) => s.name === chosen);
  try {
    const list = await dataClient.collection("skills").getList<{ name: string; file_markdown?: string }>(1, 100, {});
    const updated = list.items.find((x: any) => x.name === chosen && x.file_markdown);
    if (updated && idx >= 0) {
      skills[idx] = { ...skills[idx], prompt: updated.file_markdown };
      addStep(`已加载 Skill 库新版「${chosen}」（含复盘校准）`, "info");
    } else if (updated && idx < 0) {
      // 库里有但内置没有：追加为额外 skill
      skills.push({ name: chosen, description: updated.file_markdown ? `自定义分析 Skill（${chosen}）` : "", prompt: updated.file_markdown });
      addStep(`已加载 Skill 库自定义 Skill「${chosen}」`, "info");
    }
  } catch { /* Skill 库不可用时用内置默认 */ }
  if (chosen === SKILL_DEFAULT_NAME) {
    const idx2 = skills.findIndex((s: any) => s.name === chosen);
    if (idx2 >= 0) skills[idx2] = { ...skills[idx2], prompt: `${skills[idx2].prompt || ""}${GAP_UP_STYLE_PATCH}` };
  }
  return { skills, injectedName: chosen };
}

async function getSession(client: any, skillId?: string | null): Promise<any> {
  // 解读期间保留已完成的规则结果展示。
  addStep("创建 AI 会话（注入所选分析 Skill）…", "info");
  const { skills, injectedName } = await buildSkillsToInject(skillId);
  const session = await client.sessions.create({
      config: { model: FIXED_MODEL },
    intent: "9:30-9:50窗口上涨推荐",
    skills: skills.map((s: any) => ({
      name: `myorg/${s.name}`,
      files: [{ path: "SKILL.md", content: `# ${s.name}\n\n${s.description}\n\n${s.prompt}` }],
    })),
  });
  try {
    await declareSessionApp(session);
  } catch { /* 可选 */ }
  _session = session;
  addStep(`会话就绪 ✓（分析框架：${injectedName}）`, "done");
  return session;
}

// ---------- 订阅实时过程 ----------
// 已处理过的消息 entry_id（避免重复记录）
const _seenEntries = new Set<string>();
// 上一条助手文本的长度（流式增量去重）
let _lastTextLen = 0;

function attachProcessListener(session: any) {
  return session.subscribe(() => {
    try {
      const st = session.getState();
      const msgs = st?.messages || [];
      // 只处理新增的消息（按 entry_id 去重）
      for (const msg of msgs) {
        if (!msg.entry_id || _seenEntries.has(msg.entry_id)) continue;
        _seenEntries.add(msg.entry_id);
        // 工具调用
        if (msg.tool_calls && msg.tool_calls.length > 0) {
          for (const tc of msg.tool_calls) {
            const name = tc.function?.name || tc.name || "工具";
            addStep(`⚙ 调用 ${name}`, "tool");
          }
        }
        // 思考过程（截短，避免长推理刷屏）
        if (msg.reasoning) {
          const r = String(msg.reasoning).slice(0, 100);
          addStep(`🧠 ${r}${String(msg.reasoning).length > 100 ? "…" : ""}`, "thinking");
        }
        // 助手完成的文本（只在消息完成时记录一次，不追流式增量）
        if (msg.role === "assistant" && msg.status !== "streaming") {
          const txt = Array.isArray(msg.content)
            ? msg.content.map((c: any) => (typeof c === "string" ? c : c?.text || "")).join("")
            : String(msg.content || "");
          if (txt.trim()) {
            // 只记录前 150 字，避免超长输出刷屏；完整内容在结果里
            addStep(`✍ ${txt.trim().slice(0, 150)}${txt.trim().length > 150 ? "…" : ""}`, "text");
          }
        }
      }
      _lastTextLen = 0;
    } catch { /* ignore */ }
  });
}

// ---------- 发送并等待（带过程）----------
async function sendAndWait(session: any, text: string): Promise<string> {
  if (typeof session.send !== "function") throw new Error("SDK 不支持直接发送");
  const ok = await sendAnalysisTask(session, text, "请解读本次规则引擎的推荐结果。");
  if (!ok) {
    const st = session.getState?.();
    throw new Error(st?.errorMessage || "消息发送失败");
  }
  // 等待完成，最多 180s
  const t0 = Date.now();
  while (Date.now() - t0 < 180_000) {
    try {
      const st = session.getState();
      const msgs = st?.messages || [];
      const done = !st?.isStreaming && (st?.status === "completed" || st?.status === "failed" || st?.status === "interrupted");
      if (done) {
        if (st?.status === "failed" || st?.status === "interrupted") throw new Error(st?.errorMessage || "AI 解读运行失败或已中断");
        const assistantMsgs = msgs.filter((m: any) => m.role === "assistant");
        const lastAssistant = assistantMsgs[assistantMsgs.length - 1];
        if (lastAssistant) {
          const content = lastAssistant.content || lastAssistant.parts || [];
          const textPart = Array.isArray(content)
            ? content.map((c: any) => (typeof c === "string" ? c : c?.text || "")).join(" ")
            : String(content || "");
          if (textPart.trim()) return textPart.trim();
        }
      }
    } catch (e) {
      if (e instanceof Error && e.message !== "分析失败") throw e;
      if (e instanceof Error && e.message === "分析失败") throw e;
      throw e;
    }
    await new Promise((r) => setTimeout(r, 600));
  }
  throw new Error("等待 AI 回复超时（180s）");
}

// ---------- 解析结果 ----------
function parseGapResult(resp: string | any): any {
  if (typeof resp === "object" && resp !== null) return resp;
  const text = String(resp || "");
  const m = text.match(/\{[\s\S]*\}/);
  if (m) {
    try { return JSON.parse(m[0]); } catch { /* fallthrough */ }
  }
  return { summary: text.slice(0, 500), action: text.includes("空仓") ? "空仓" : "BUY" };
}

// ---------- 确定性校正：以规则裁决（decision_picks）为唯一基准，LLM 只做解读 ----------
// 2026-08-20：相同数据→多次分析结果一致。选股集合+排序+gap_prob 由后端确定性计算决定；
// LLM 输出的 picks 仅用于提取每只票的文字解读（reasons/risks/main_intent/news_lifecycle/expected_gap），
// gap_prob 允许在 ±llm_adjust_max 内微调但**不改变排序**（排序恒以 base_gap_prob 为准）。
// 用户确认：70%优先、最多输出3家；不足3家时从剩余候选按概率降序补齐并标记降级。仅候选池真空时输出空仓。
function reconcilePicks(parsed: any, decisionPicks: any[], decisionMeta: any, overnightRisk?: any): any {
  if (!decisionMeta?.enabled || !Array.isArray(decisionPicks)) return parsed;
  const llmPicks = Array.isArray(parsed.picks) ? parsed.picks : [];
  const llmByCode = new Map<string, any>(llmPicks.map((p: any) => [String(p.code), p]));
  if (decisionPicks.length === 0) {
    // 规则裁决：候选池真空（所选板块无可用非涨停股票）→ 空仓。
    // 2026-09-16 v75：家数区间已固定为 3~5 只，弱市不再减少家数；此处仅处理真空场景。
    return {
      ...parsed,
      action: "空仓",
      picks: [],
      avoid_list: parsed.avoid_list?.length ? parsed.avoid_list : ["规则裁决：所选板块内候选池为空，无可用推荐标的"],
      summary: parsed.summary || "规则裁决：候选池为空，建议空仓等待。",
    };
  }

  const cleanHit = (h: any) => String(h || "").replace(/[+-]\d+(\.\d+)?$/, "");
  const picks = decisionPicks.map((dp: any) => {
    const lp = llmByCode.get(String(dp.code));
    const base = Number(dp.base_gap_prob);
    // 核心概率完全采用规则引擎结果；不再允许 LLM 改写，避免相同快照出现不同概率。
    const gap = base;
    const detail = dp.base_gap_detail || {};
    const hits = (Array.isArray(detail.hits) ? detail.hits : []).map(cleanHit).filter(Boolean);
    const flags = dp.flags || {};
    const risks: string[] = [];
    if (flags.dump) risks.push("放量下跌出货嫌疑");
    if (flags.volume_trap) risks.push("放量滞涨");
    if (flags.high_pos) risks.push("60日高位");
    if (flags.same_day_surge_risk && !detail.same_day_surge_exempt) risks.push("当日大涨后次日兑现风险，建议降低仓位");
    if (detail.momentum_realize_risk) risks.push("近3日/20日涨幅或近期涨停过密，存在累计涨幅兑现风险，建议降低仓位");
    if (detail.negative_news_risk) risks.push(`相关利空消息${detail.negative_news_hits || ""}，需核实监管/业绩/减持等风险`);
    if (detail.sector_pump_risk) risks.push("板块涨多次日分歧/补跌风险");
    if (detail.sector_flow_guard) risks.push("板块资金流入但板块涨不动，持续性存疑");
    if (dp.sector_filtered) risks.push("板块轮动力低于40分，按策略降级并控制仓位");
    if (dp.is_degraded) {
      risks.push("降级推荐：低于70%优先线，确定性不足，建议轻仓");
    }
    if (lp && Array.isArray(lp.risks)) {
      for (const r of lp.risks) if (typeof r === "string" && r.trim()) risks.push(r.trim());
    }
    const reasons: string[] = [];
    for (const r of [...hits, ...(Array.isArray(dp.reasons) ? dp.reasons : []), ...(lp && Array.isArray(lp.reasons) ? lp.reasons : [])]) {
      if (typeof r === "string" && r.trim() && !reasons.includes(r.trim())) reasons.push(r.trim());
    }
    return {
      code: String(dp.code),
      name: dp.name || "",
      sector: dp.hybk || lp?.sector || "",
      selected_sectors: dp.selected_sectors || [],
      membership_sources: dp.membership_sources || [],
      six_dim_reasons: Object.fromEntries(Object.entries(dp.six_dim || {}).map(([k, v]: [string, any]) => [k, v.reason || (v.score == null ? "数据不足，仅此维不计分" : (v.hits || []).join("；") || "未命中加分信号")])),
      gap_prob: gap, last_price: dp.last ?? null, change_pct: dp.pct ?? null,
      is_degraded: Boolean(dp.is_degraded),
      score_relaxed: Boolean(dp.score_relaxed_pick || dp.score_relaxed),   // 2026-09-16 v75：因板块内放宽门槛入池
      same_day_surge_degraded: Boolean(dp.same_day_surge_degraded),
      expected_gap: lp?.expected_gap || "数据不足",
      main_intent: lp?.main_intent || hits[0] || "规则引擎综合信号",
      news_lifecycle: lp?.news_lifecycle || (hits.some((h: string) => h.includes("消息")) ? "消息面共振" : "规则引擎信号"),
      reasons: [ ...reasons.slice(0, 6), ...(dp.membership_sources || []).map((m: any) => `成分来源：${m.source}${m.coverage_note ? "；" + m.coverage_note : ""}`) ],
      risks: [...new Set(risks)].slice(0, 4),
      action: "半路",
      data_source: dp.source || dp.src || "",
      data_time: dp.time || dp.source_time || dp.tech?.source_time || "",
      six_dim: dp.six_dim || undefined,   // 六维评分（技术/筹码/资金/消息/情绪/板块，规则引擎确定性计算）
      predicted_close: dp.predicted_close || dp.base_gap_detail?.predicted_close || null,
      market_volume_ratio: dp.market_vol_ratio ?? null,
      sector_confirmation: dp.sector_confirmation || null,
      six_dim_structure: dp.six_dim_structure || null,   // 2026-09-13 v73 六维结构（趋势/个股协同背离 + 环境暴露度）
    };
  });
  // decision_picks 已由后端完成70%优先和家数区间（3~5只）补齐；此处不得重排或删减
  const riskWarning = ["HIGH", "MEDIUM", "UNKNOWN"].includes(String(overnightRisk?.level))
    ? String(overnightRisk.warning || "慎重买股过夜") : "";
  // 2026-09-16 v75：仅当所选板块内确实无票可补时才少于 min_picks，必须明示。
  const minPicks = Number(decisionMeta?.min_picks ?? 3);
  const picksShort = Math.max(0, minPicks - picks.length);
  const shortWarn = picksShort > 0
    ? `所选板块内候选不足 ${minPicks} 只（实际 ${picks.length} 只），已按现有最优候选推荐，未跨板块补数。` : "";
  const riskPicks = (riskWarning || shortWarn)
    ? picks.map((p: any) => ({
        ...p,
        risks: [...new Set([...(p.risks || []), ...(shortWarn ? ["候选不足：板块内可用标的有限，注意集中度风险"] : []), ...(riskWarning ? [riskWarning] : [])])].slice(0, 5),
      }))
    : picks;
  let summary = riskWarning && !String(parsed.summary || "").includes("慎重买股过夜")
    ? `${parsed.summary || ""}${parsed.summary ? " " : ""}${riskWarning}` : parsed.summary;
  if (shortWarn && !String(summary || "").includes("候选不足")) {
    summary = `${summary || ""}${summary ? " " : ""}${shortWarn}`;
  }
  return { ...parsed, summary, picks: riskPicks, action: riskPicks.length ? "BUY" : "空仓", overnight_risk: overnightRisk || parsed.overnight_risk };
}

function rulesResult(data: any, sectors: string[]) {
  const stats = data.poolStats || {};
  const market = data.market || {};
  const env = stats.market_env_score;
  const rotation = stats.sector_rotation_score;
  return {
    date: stats.analysis_date || market.analysis_date,
    time: market.source_time,
    selected_sectors: sectors,
    interpretation_status: "not_generated",
    interpretation_note: "规则结果已生成，登录 Blade Agent 后可生成文字解读",
    market_trend: { level: market.index_trend || "暂不判断", basis: `市场评分 ${env?.score ?? "—"}，${env?.normalization_note || "数据不足"}；${env?.position_note || "市场缺项，谨慎控制仓位"}` },
    market_temp: market,
    market_env_score: env,
    sector_rotation_score: rotation,
    membership: stats.membership,
    coverage: stats.coverage,
    decision: data.decisionMeta,
    summary: `${sectors.join("、")} · 行情分析日 ${stats.analysis_date || market.analysis_date || "未知"}；消息按本次检索时间单列，非历史回测。市场${env?.normalization_note || "数据不足"}，板块${rotation?.normalization_note || "数据不足"}。${env?.position_note || "缺项仅影响对应维度"}。规则估计概率未经长期回测校准。成分来源：${[...new Set((stats.membership || []).map((m: any) => m.source))].join("；")}。${(stats.membership || []).some((m: any) => !m.complete) ? "部分行业名单未取全，详见成分来源。" : ""}`,
  };
}

// ---------- 主入口：一键分析 ----------
// skillId: 推荐页选择的 Skill 名（默认 stock-gap-up 当前分析方法）
const SKILL_DEFAULT_NAME = "stock-gap-up";
const GAP_UP_STYLE_PATCH = `

# 2026-08-26 选股偏好补丁
- 连续大涨追高票不得推荐：规则引擎已将连续大涨且近5日累计涨幅偏高的股票排除；不要为了凑足数量重新加入。
- 当日涨幅 >6% 的股票默认降低推荐优先度并提示次日兑现风险；仅当规则引擎明确标记大盘处于放量、情绪高涨、至少两大指数连续多日向上的主升阶段时豁免。
- 优先连续小涨、量价温和、上涨节奏健康且没有明显透支的股票。
- 优先趋势总体向上、回踩确认后重新上涨的股票：均线多头/站上20日线基础上，出现回踩后恢复上涨信号时应优先解读。
- 推荐家数固定区间：**最少3只、最多5只**（2026-09-16 v75 用户确认），任何行情都不减家数（弱市只降仓位）。候选池中 base_gap_prob ≥70%的股票优先推荐；不足3只时由规则引擎在**已选板块内**放宽门槛按概率降序补齐并标记 is_degraded=true，降级票必须提示低概率/轻仓；仅当板块内确实无票可补（decision.picks_short>0）时才如实少推。
`;

export async function runAnalysis(input: { selectedSectors: string[]; skillId?: string | null }): Promise<any> {
  // 已在分析中则忽略
  if (state.interpreting || state.stage === "fetching" || state.stage === "creating" || state.stage === "analyzing" || state.stage === "auth") {
    return state.result;
  }
  // 重置（新会话新消息，清空去重集合避免旧 entry_id 导致日志漏显示）
  _currentBatch = null;
  _seenEntries.clear();
  _lastTextLen = 0;
  state = {
    stage: "idle", steps: [], dataInfo: "", result: null,
    error: null, sessionId: null, startedAt: Date.now(), elapsedMs: 0,
  };
  emit();
  addStep("开始分析…", "info");

  try {
    // 0) 客户端就绪
    const client = _client;
    if (!client) _client = bladeClient;

    // 1) 抓实时数据
    patch({ stage: "fetching" });
    const data = await fetchGapData(input.selectedSectors);
    const m = data.market || {};
    const ps = data.poolStats || {};
    patch({ dataInfo: `涨停 ${m.limit_up_count} 家 · 情绪 ${m.level} · 趋势 ${m.index_trend} · ${ps.market_regime === "main_rise" ? "🔥主升期" : ps.market_regime === "weak" ? "⚠弱市期" : "↔震荡轮动"} · 实际取得 ${ps.total ?? "-"} 只（${(ps.membership || []).some((m: any) => !m.complete) ? "部分名单" : "完整名单"}）已分析 · 预筛 ${ps.shortlist_count ?? (data.pool || []).length} 只 · ${data.fetched_ms}ms` });

    let parsed: any = rulesResult(data, input.selectedSectors);
    // 确定性校正：以 decision_picks 为唯一基准（选股/排序/概率），LLM 仅提供解读文字
    parsed = reconcilePicks(parsed, data.decisionPicks || [], data.decisionMeta || {}, data.overnight_risk);

    const raw = JSON.stringify(parsed);
    patch({
      stage: "done",
      result: { ...parsed, raw },
      elapsedMs: Date.now() - (state.startedAt || Date.now()),
    });
    addStep("✅ 分析完成", "done");

    // 分析完成自动追加写入复盘：每次分析保留独立记录，历史复盘结果不被删除。
    // 不阻塞主流程：写入失败仅记录日志，不影响本次分析结果展示。
    try {
      const trend = parsed.market_trend || {};
      const temp = parsed.market_temp || {};
      // A20：自动写入时同步冻结评分快照（与 PickDetail.buildScoreSnapshot 同一契约，
      // 引擎层不引 UI 组件，内联实现；六维名与策略文档 20261007 一致）
      const DIM_KEYS = ["tech", "chip", "fund", "news", "sentiment", "sector"];
      const frozenPicks = (Array.isArray(parsed.picks) ? parsed.picks : []).map((p: any) => {
        const dims: Record<string, number | null> = {};
        let valid = 0, total: number | null = null;
        for (const k of DIM_KEYS) {
          const s = p?.six_dim?.[k]?.score;
          dims[k] = typeof s === "number" && isFinite(s) ? s : null;
          if (dims[k] !== null) { valid++; total = (total ?? 0) + (dims[k] as number); }
        }
        return {
          ...p,
          score_snapshot: {
            six_total: valid > 0 ? total : null,
            valid_dims: valid,
            dims,
            gap_prob: typeof p?.gap_prob === "number" && isFinite(p.gap_prob) ? p.gap_prob : null,
            contract_version: "six-dim@20261007",
            data_source: p.data_source,
            data_time: p.data_time,
            frozen_at: new Date().toISOString(),
          },
        };
      });
      const saved = await saveToReview({
        date: parsed.date || new Date().toLocaleDateString("sv-SE", {timeZone: "Asia/Shanghai"}),
        created_at: new Date().toISOString(),
        picks: JSON.stringify(frozenPicks),
        market_snapshot: JSON.stringify({ ...trend, ...temp }),
        action: parsed.action === "空仓" ? "空仓" : "BUY",
        summary: parsed.summary,
        raw,
        skill_id: input.skillId || SKILL_DEFAULT_NAME,
      });
      patch({ result: { ...state.result, picks: frozenPicks, recommendation_id: saved.created.id } });
      _currentBatch = { input, data };
      addStep(`📥 已自动写入复盘历史（${Array.isArray(parsed.picks) ? parsed.picks.length : 0} 只）`, "done");
    } catch (e) {
      console.error("[analyzeEngine] 自动写入复盘失败:", e);
      addStep("⚠ 自动写入复盘失败（不影响本次分析）", "error");
    }

    if (state.result?.recommendation_id && _client?.hasToken()) await interpretCurrentRecommendation(false);
    return state.result;
  } catch (e: any) {
    patch({ stage: "error", error: e?.message || String(e) });
    addStep(`❌ ${e?.message || String(e)}`, "error");
    throw e;
  } finally {
    _sessionBusy = false;
  }
}

let _currentBatch: { input: { selectedSectors: string[]; skillId?: string | null }; data: any } | null = null;
function buildInterpretationPrompt(data: any, input: { selectedSectors: string[] }) {
    const m = data.market || {};
    // 4) 组装 prompt 发送
    // 规则裁决模式：后端 decision_picks 已按 base_gap_prob 确定性排序选好
    //    （2026-09-16 v75：最少3只、最多5只；70%优先，不足时在已选板块内放宽补齐），
    //    LLM 的角色 = 大盘研判 + 对每只候选做微调解读（不改变选股/排序）。
    const poolAll = data.pool || [];
    const dm = data.decisionMeta || {};
    const decisionOn = !!(dm.enabled && Array.isArray(data.decisionPicks));
    if (decisionOn) {
      const deg = Number(dm.degraded_count ?? 0);
      const short = Number(dm.picks_short ?? 0);
      const relax = Number(dm.relaxed_picks?.shortlist_relaxed ?? 0);
      addStep(`⚖ 规则裁决已启用：确定性算法按 base_gap_prob 选出 ${data.decisionPicks.length} 只（家数区间 ${dm.min_picks ?? 3}~${dm.top_n ?? 5} 只；${dm.min_gap ?? 70}%优先${deg > 0 ? `，降级补齐 ${deg} 只` : "，无降级"}${relax > 0 ? `，板块内放宽入池 ${relax} 只` : ""}${short > 0 ? `，板块内候选不足少推 ${short} 只` : ""}）`, "done");
    }
    if (poolAll.length === 0) {
      addStep(`候选池为空：所选板块今日无可用非涨停股票，输出空仓`, "info");
    } else {
      const ps = data.poolStats || {};
      addStep(`候选池：${poolAll.length} 只（已取成员 ${ps.total ?? "?"} 只 → 预筛 ${ps.shortlist_count ?? "?"} 只；无跨板块补充）`, "info");
    }
    const poolBrief = poolAll.map((p: any) => {
      const t = p.tech || null;
      return {
        code: p.code, name: p.name, pct: p.pct, hybk: p.hybk || "", selected_sectors: p.selected_sectors || [],
        main_inflow: p.main_inflow, main_inflow_pct: p.main_inflow_pct,
        turnover: p.turnover, vol_ratio: p.vol_ratio, source: p.source,
        score: p.score ?? null,        // 规则引擎评分（五层硬指标加权）
        reasons: p.reasons || [],      // 评分理由（触发哪些指标）
        flags: p.flags || {},          // 风险标记（高位/放量滞涨/出货/超跌）
        base_gap_prob: p.base_gap_prob ?? null,   // 确定性窗口上涨概率（规则裁决基准）
        tech: t || null,               // 完整技术面（均线/MACD/KDJ/量比/换手/筹码/支撑压力/超跌）
        tail: p.tail || null,          // 尾盘分时（尾盘量能占比/尾盘涨幅/最后5分钟拉升）
      };
    });
    // 规则裁决候选（确定性）：供 LLM 逐只解读，禁止增删改排序
    const decisionBrief = (data.decisionPicks || []).map((p: any) => ({
      code: p.code, name: p.name, pct: p.pct, hybk: p.hybk || "", selected_sectors: p.selected_sectors || [],
      base_gap_prob: p.base_gap_prob, score: p.score ?? null,
      predicted_close: p.predicted_close || p.base_gap_detail?.predicted_close || null,
      market_vol_ratio: p.market_vol_ratio ?? null,
      is_degraded: Boolean(p.is_degraded),
      same_day_surge_degraded: Boolean(p.same_day_surge_degraded),
      reasons: p.reasons || [], flags: p.flags || {},
      base_gap_detail: p.base_gap_detail || null,
      six_dim: p.six_dim || null,          // 六维评分（技术/筹码/资金/消息/情绪/板块，2026-08-24）
      tech: p.tech || null, tail: p.tail || null,
      sector_confirmation: p.sector_confirmation || null,
      // 2026-08-21 新增：超跌多日/前日大涨兑现判断所需字段（透传 tech）
      chg_3d: p.tech?.chg_3d ?? null, chg_5d: p.tech?.chg_5d ?? null, chg_20d: p.tech?.chg_20d ?? null, prev_pct: p.tech?.prev_pct ?? null,
      consec_down_days: p.tech?.consec_down_days ?? 0,
      consec_up_days: p.tech?.consec_up_days ?? 0, consec_big_up_days: p.tech?.consec_big_up_days ?? 0,
      consec_small_up_days: p.tech?.consec_small_up_days ?? 0, pullback_pct: p.tech?.pullback_pct ?? null,
      pullback_recover: Boolean(p.tech?.pullback_recover),
    }));
    const userMsg = JSON.stringify({
      task: `这是全新的独立分析任务，仅依据本次提供的 market / pool / sector_flow / news 数据独立判断，不要参考或沿用任何历史对话中的推荐结论。

**ST 股票硬排除（最高优先级）**：名称包含“ST”或“*ST”的股票一律不得分析、推荐或用于补足数量。

**板块范围硬约束（最高优先级）**：本次用户选择的板块仅为 selected_sectors 数组中的板块。你只能分析和推荐这些板块，未选板块不得出现在理由、风险、avoid_list、summary 或任何对比中；不得用未选板块补足数量。若 selected_sectors 为空，必须输出 picks=[]、avoid_list=[]，并说明未提供板块选择，未执行板块选股。

**分析模式：三层条件概率模型 + 规则裁决（保证相同数据多次分析结果一致）**
系统的确定性规则引擎采用自上而下三层条件概率模型：
- 第一层：市场环境评分（market_env_score）→ 决定【仓位建议与风险提示】（弱市轻仓≤20%、震荡30-50%、强势60-80%），**不再决定推荐家数**
- 第二层：板块轮动力评分（sector_rotation_score）→ 前置过滤器，评分低于阈值的板块标记降级
- 第三层：个股六维评分（base_gap_prob）→ 在前两层过滤后按概率降序裁决出候选

规则引擎已从候选池中按 base_gap_prob（次日 9:30-9:50 窗口上涨概率，${dm.min_gap ?? 70}%优先）降序裁决出 ${decisionBrief.length} 只候选（见 decision_picks）。**选股与排序已由算法确定，你不得增删、不得调整顺序**。**推荐家数必须保持在决策元数据给出的区间内：最少 ${dm.min_picks ?? 3} 只、最多 ${dm.top_n ?? 5} 只，任何行情都不减家数**；不足 ${dm.min_picks ?? 3} 只时引擎已在【本次已选板块内】放宽门槛按概率降序补齐并标记降级（decision.relaxed_picks 给出放宽只数），仅当板块内确实无票可补（decision.picks_short>0）时才会少推，此时必须明确提示“候选不足3只”。你的职责：

**第 0 步（新增且必须先做）：全网核查当夜重大事件**
本次输入包含 overnight_risk 和 major_events，它们来自东财7x24 / 新浪7x24 / 新浪滚动 / 公司公告的实时检索。必须优先核查 major_events，特别是海外龙头财报、业绩指引、订单、产品发布等会影响 A 股映射板块的公司事件。若存在明确重大事件，必须在 summary、相关板块逻辑和 picks.risks 中引用事件、来源、时间，并说明“慎重买股过夜”或事件已落地后的映射影响；不得把重大公司事件当作普通快讯跳过。若消息源缺失，必须披露“检索并非全覆盖”。

**第 1 步（必做）：分析大盘环境，输出市场环境评分解读**
先用 market 数据判断大盘：趋势（指数 20 日线 / 均线多空 / 近 5 日跌幅）+ 情绪（涨停家数 / 连板高度 / 炸板率）+ 量能（成交量相对20日均量）+ 赚钱效应（涨停股今日平均涨幅），在 market_trend / market_temp 中给出明确结论。market_env_score 已给出市场环境评分（0-100）和分层结果（strong/neutral/weak），请在 summary 中引用并解读：
- strong（>=70分）：强势市场，按上限推满（默认最多5只），仓位 60-80%
- neutral（40-70分）：震荡市场，**家数仍不少于3只**，仓位 30-50%
- weak（<40分）：弱势市场，**系统不再减少推荐家数（仍保底最少3只）**，但仓位建议下调到≤20%，并在 summary 与每只 risks 中明确提示大盘风险。**不得以“行情弱/情绪低”为由自行减少家数或输出空仓**。
market.regime 已给出当前市场阶段（main_rise/rotation/weak），与 market_env_score 配合使用。

**新增情报源解读（2026-09-11）**：
- **北向资金**（market.northbound_flow）：today_net>0 为净流入（利好），<0 为净流出（利空），cum_5d 为近5日累计。大幅净流入(>50亿)→次日上涨概率高，大幅净流出(<-50亿)→次日下跌概率高。必须在 summary 中引用北向资金流向。
- **商品期货**（market.commodities）：crude_oil=原油(gold=黄金/us_10y_yield=美债收益率/usd_index=美元指数)。原油涨→石化煤炭利好，黄金涨→贵金属利好，美债收益率>4.5%→成长股承压，美元走强→北向资金可能流出。相关板块股票的 risks 中要提示商品价格影响。
- **龙虎榜**（market.dragon_tiger）：每只候选的 dragon_tiger 字段标记是否上榜、institutional_net 为机构净买入（正=机构买入利好，负=机构卖出利空）。机构买入的股票 reasons 注明“龙虎榜机构净买入”，机构卖出的 risks 注明“龙虎榜机构净卖出，兑现风险”。
- **概念板块资金流**（market.concept_flow）：概念板块资金流向比行业板块更精准反映热点轮动方向。所选板块相关的概念资金大幅流入→板块延续概率高，大幅流出→板块退潮风险。

**利率环境与六维结构（2026-09-13 v73，六维框架内的结构关系，不新增维度、不做统一加权）**：
- market.rate_environment 给出当前环境：external（美债收益率→ duration 远期贴现压力 / valuation 估值压制压力）+ domestic（国内流动性：Shibor 趋势 / 人民币汇率 → funding 资金链压力）。pressures 里三个值就是当期压力强度（0~1），active=true 表示存在压力。
- 每只候选的 six_dim_structure 给出**该股六维分值的结构关系**（不是环境给的统一调整，而是个股自身差异）：
  - trend 趋势组（tech 技术 + sector 板块）、own 个股组（chip 筹码 + fund 资金）、catalyst 催化组（news 消息 + sentiment 情绪）
  - relation 结构判定：resonance 共振（趋势与个股双确认）/ trend_led_divergence 趋势-个股背离（趋势高但筹码资金不确认，最危险）/ own_led_divergence 个股独立强势（需催化确认）/ weak_both 双弱 / neutral
  - exposure 该股对三类压力的暴露度：duration（靠远期故事/主题弹性）、valuation（高 数据库）、funding（主力资金弱/缩量/小市值）——**全部来自该股自身数据，不看行业标签**
  - adj 结构调整值（已确定性并入 base_gap_prob 并有上限），hits 为可追溯的命中信号
- **解读要求**：
  - resonance：reasons 说明"趋势与个股相互确认（技术/板块与筹码/资金共振）"。
  - trend_led_divergence：**risks 必须写"趋势由板块/大盘带起、个股筹码资金不确认，存在高开低走/次日兑现风险"**；若环境压力存在，追加"高利率下该背离风险被放大"。
  - own_led_divergence：有催化确认→reasons 写"个股独立强势且催化确认"；无催化→risks 写"仅为个股独立行情、趋势不支持，缺催化难持续"。
  - 环境 active=true 时：exposure.duration/valuation 高的候选，risks 提示"远期故事/高估值在利率压力下受贴现压制"；own 高、exposure 低的候选，reasons 说明"自身筹码资金确认强，在压力环境下反而具备确定性相对优势"。
  - **不得援引任何固定赛道名单**（如"某行业就是硬需求"）；只能基于该股自身六维结构与真实数据下判断。
  - rate_environment.active=false 时，无需讨论利率环境，仍可引用 six_dim_structure 的结构关系，按现有六维逻辑正常解读。

**推荐数量决策（2026-09-16 v75 修正，务必按此解读）**：
- **家数固定区间：最少 ${dm.min_picks ?? 3} 只、最多 ${dm.top_n ?? 5} 只，与行情强弱无关**。弱市不减少家数、不空仓，只调整仓位建议与风险措辞。
- **趋势向好时按上限推满**（decision.trend_priority_applied=true，附带 trend_detail 指数明细）：**不得以“情绪分/量能分不够”为由减少家数**，也不能把多只都当成降级票。
- **候选不足时的处理**：引擎已在已选板块内放宽门槛补齐（decision.relaxed_picks.shortlist_relaxed / picks_relaxed 可追溯），**不得跨板块补数、不得用 ST 或涨停股补数**；仅当 decision.picks_short>0（板块内实在无票可补）时如实少推，并在 summary 明确写“候选不足3只”。
- **概率语义（v74）**：概率已启用真实校准（prob_calibration，35~75 区间），它接近实际命中率而非虚高值——50~60% 意味着“约一半多机会冲高”，不是低质量信号；解读时不要因概率数值不如以前高就否定推荐，而应结合 market_env_score、结构关系与六维分值说明确定性强弱。

**第 2 步：对 decision_picks 里的每只候选做解读（保持 code/排序不变）**
站在主力视角逐只研判，为每只候选补充：
- gap_prob：必须采用规则引擎 base_gap_prob，不得改写核心概率或排序。
- expected_gap：预期的次日 9:30-9:50 窗口内冲高幅度（如 "2-4%"，指窗口内最高价较今日最终收盘价能冲到的幅度）
- predicted_close：解读规则引擎给出的14:30预测收盘状态；必须明确“盘中预测、待收盘确认”，不得把预测当作收盘事实。
- main_intent：主力意图判断（吸筹/启动/拉升/出货嫌疑）
- news_lifecycle：消息生命周期（新发酵/持续发酵/已发酵完/无消息）
- six_dim_reasons：**逐维解读六维评分（必做，2026-08-24 用户重构要求）**——候选的 six_dim 字段给出技术/筹码/资金/消息/情绪/板块六维的确定性分值（0-100）与命中信号，请用自然语言对每一维做一句话解读（为什么这个分高/低、意味着什么），作为推荐理由的分项依据
- reasons：给出 2-4 条依据（可引用 six_dim 各维信号 + base_gap_detail.hits 的确定性信号 + 你的消息面/主力视角判断）
- risks：列出风险（含大盘风险，如 "市场环境评分低，建议轻仓"；若 sector_filtered 标记则写 "板块轮动力评分低，板块趋势向下"）
- action：打板/半路/观望

**核心目标与命中口径**：14:30完成可交易决策，预测今日收盘状态并以今日最终收盘价为基准，寻找次日9:30-9:50窗口内最高涨幅和上涨概率最大的股票。实际命中仍是窗口内最高价较今日最终收盘价冲高 ≥1% 且 9:50 时点不深跌。（盘中冲高也算、高开低走不算）。你不是在选"开盘高开的票"，而是在选"开盘后 20 分钟内能冲起来、且不快速破位的票"。解读 expected_gap 时请用"窗口冲高幅度"语义（窗口内能冲到多高），不要只描述开盘瞬间的高开幅度。

解读参考（规则引擎已确定的确定性信号，见 base_gap_detail.hits）：**连续大涨追高风险⚠的股票已被规则引擎排除，不得推荐；优先连续小涨、趋势总体向上且回踩后重新转强的股票**。出现“连续小涨(温和启动)”时，reasons 说明上涨节奏健康、未明显透支；出现“上升趋势回踩后转强”时，reasons 说明均线多头/站上20日线基础上先回踩再恢复上涨。消息面共振、主力净流入、资金占比强、温和放量、换手适中、均线多头站上20日、MACD零上金叉、筹码集中/突破密集区、尾盘温和推升吸筹、超跌反弹组合、超跌多日、板块情绪加成、板块近5日跌补涨（跌多板块次日大概率补涨）、业绩支撑板块超跌错杀修复（半导体/芯片/医药/新能源/军工等真业绩成长板块，跌多了次日大概率涨）、跷跷板切回科技（防御强科技弱次日资金回归科技）。风险项（flags/hits）：出货嫌疑/放量滞涨/高位/超买/当日大涨兑现⚠/前日大涨兑现⚠/板块近5日大涨⚠/防御板块避险一日游⚠（银行/石油/煤炭/电力/黄金/白酒等弱市避险资金，次日可能低走）/板块资金流入但板块涨不动(护盘迹象⚠)/跷跷板防御一日游（防御强次日不接力） 会拉低 base_gap_prob（兑现为软惩罚，候选仍可入选，只是概率扣分；大盘缩量时兑现/分歧惩罚加倍）。缩量标记：hits 出现"大盘缩量(存量博弈)"或"大盘+个股双缩量(存量博弈强化)"表示市场缩量、增量资金不足，板块轮动规律生效——涨多板块次日易分歧、跌多板块次日易补涨。跷跷板信号（seesaw 字段）：mode=defense_strong 表示防御强科技弱（次日资金回归科技）；tech_strong 表示科技强防御弱（科技主线延续，防御不接力）。

**五大原则（2026-08-21 用户补充，规则引擎已体现，解读须呼应）**：
1. **超跌多日有反弹趋势**：tech.chg_5d ≤ -4 且 consec_down_days ≥ 2 的超跌股（尤其缩量企稳+低位吸筹），次日反而可能拉起，main_intent 可判"低位吸筹"，reasons 注明"超跌多日反弹"，不要因当天绿盘否定。
2. **当日大涨后次日易兑现**：个股当日涨幅 >6% 默认降级优先度并提示兑现风险；仅在规则引擎给出主升阶段豁免信号时不扣该项概率。**前日涨得多→次日易兑现**：tech.prev_pct > 7 且 chg_5d > 12 的股票（尤其所属大涨板块在行情不好时），次日开盘冲高易被兑现砸盘（9:50 前可能破位）——hits 出现"前日大涨兑现风险⚠"即已扣分（大盘缩量时扣 8 分加倍）；若 hits 出现"豁免兑现"说明当日快讯有持续利好发酵，reasons 注明；否则 risks 必须写"前日大涨次日兑现风险"。
3. **防御板块一日游风险（弱市避险资金）**：银行/石油/煤炭/电力/公用/黄金/白酒等防御板块，大盘弱时避险资金涌入常一日游、次日直接低走——hits 出现"防御板块避险一日游-4"即已扣分；若 hits 出现"防御板块但...(豁免一日游扣分)"说明有消息持续催化/主力真实吸筹/尾盘温和吸筹，reasons 注明持续性逻辑；否则 risks 必须写"防御板块避险一日游风险，次日可能低走"，并确认该股是否有独立于板块的持续性催化（真消息/真资金/真吸筹），没有就压低优先级。同时若 hits 出现"板块资金流入但板块涨不动(护盘迹象⚠)"，说明板块资金是防守非进攻，risks 提示持续性存疑。
4. **缩量存量博弈 → 板块轮动（涨多分歧/跌多补涨/业绩支撑错杀修复）**：hits 出现"大盘缩量(存量博弈)"或"大盘+个股双缩量(存量博弈强化)"时，市场增量资金不足、资金只做高低切换——跌多的板块次日大概率补涨、涨多的板块次日大概率分歧：候选 hits 出现"板块近5日跌...补涨"或"业绩支撑板块超跌错杀修复"时，reasons 注明"板块轮动补涨/错杀修复"（半导体/芯片/医药/新能源/军工等业绩支撑板块超跌属错杀，次日大概率涨，不要因板块当天跌而否定）；候选 hits 出现"板块近5日大涨⚠"（缩量时扣分加倍）时 risks 必须写"板块涨多次日分歧/补跌风险"。
5. **科技vs防御跷跷板切换（回测实证）**：科技与防御多数时候同涨同跌跟大盘，真正切换信号是——hits 出现"跷跷板切回科技+..."（防御强科技弱→次日资金回归科技）时，科技候选 reasons 注明"跷跷板切回科技"，reasons 可引用 seesaw.desc 的板块资金对比；hits 出现"跷跷板防御一日游-..."（防御强次日不接力）时，防御候选 risks 必须写"防御走强一日游风险，资金次日回归科技"；hits 出现"科技主线延续(防御不接力)"时，科技候选 reasons 注明"科技主线延续"但勿追高（动量减弱）。seesaw.mode=defense_strong 时优先考虑科技候选、防御候选谨慎；tech_strong 时科技主线延续。

**纪律（保证一致性，必须遵守）**：
1. picks 里的股票 = decision_picks 里的股票，一只不多一只不少，顺序与 decision_picks 完全一致（已按规则排序）；
2. 每只 gap_prob 必须采用 base_gap_prob，禁止 LLM 改写核心概率或排序；
3. decision_picks 为空仅在候选池真空（所选板块无可用非涨停股票）时输出 action="空仓"、picks=[]；**只要 decision_picks 非空，家数就必须保持在 ${dm.min_picks ?? 3}~${dm.top_n ?? 5} 只区间**（引擎已降级/放宽补齐），降级票必须提示低概率/轻仓；弱市不再减少推荐家数（只降仓位建议）；
4. 涨停股即使再强也不推荐（买不到，候选池已剔除）；
5. 只从 pool 中选股；若 pool 为空或数据缺失输出空仓。decision_picks 非空时必须全部输出，家数区间为 ${dm.min_picks ?? 3}~${dm.top_n ?? 5} 只，不得自行增加或减少候选。
6. 注意：概率已校准到更接近实际命中率，系统给出的概率值反映了真实胜率，不要怀疑概率偏低。

核心思考：如果你是主力，看过今天盘面，明天开盘 20 分钟内（9:30-9:50）会拉 decision_picks 里哪几只？优先“趋势总体向上→回踩确认→重新上涨”的票，以及连续小涨、量价温和、未明显透支的票；连续大涨追高票已由规则引擎排除，不得为了凑数重新加入。`,
      selected_sectors: input.selectedSectors,
      selected_sectors_rule: "只分析并选取 selected_sectors 内股票；禁止分析、推荐或补入其他板块；未选择板块时 picks 必须为空。",
      exclude_st_rule: "名称含 ST 或 *ST 的股票硬排除，不进入候选池、decision_picks 或 picks。",
      matched_sectors: data.matchedSectors || [],
      pool_stats: data.poolStats || {},   // 覆盖规模：全成分总数/剔除北交所/成功分析数/预筛数
      market: {
        level: m.level, limit_up_count: m.limit_up_count,
        max_boards: m.max_boards, index_trend: m.index_trend,
        indexes: m.indexes || [],
        regime: data.poolStats?.market_regime || "rotation",
        regime_desc: data.poolStats?.market_regime_desc || "",
        market_env_score: data.poolStats?.market_env_score || null,
        sector_rotation_score: data.poolStats?.sector_rotation_score || null,
        northbound_flow: data.poolStats?.northbound_flow || null,       // 2026-09-11 北向资金
        commodities: data.poolStats?.commodities || null,                // 2026-09-11 商品期货/美债/美元
        dragon_tiger: data.poolStats?.dragon_tiger || null,             // 2026-09-11 龙虎榜
        concept_flow: data.poolStats?.concept_flow || null,             // 2026-09-11 概念板块资金流
        rate_environment: data.poolStats?.rate_environment || null,       // 2026-09-13 v73 利率/流动性环境（压力型）
      },
      pool: poolBrief,
      decision_picks: decisionBrief,      // 规则裁决结果（确定性）：LLM 只能解读，不能增删/改序
      sector_flow: (data.sector_flow || []).slice(0, 20),
      news: (data.news || []).slice(0, 10),
      overnight_risk: data.overnight_risk,
      major_events: data.major_events || [],
    }, null, 2);


 return userMsg;
}
export async function interpretCurrentRecommendation(explicit = true) {
  if (state.interpreting || !_currentBatch || !state.result?.recommendation_id) return;
  const rule = state.result;
  const batch = _currentBatch;
  patch({ interpreting: true });
  let unsubscribe: (() => void) | undefined;
  let saving = false;
  try {
    // 保留点击手势：授权是首次异步操作，不先读取数据或请求网络。
    if (!await authorizeInterpretation(_client || bladeClient, explicit)) return;
    _client = _client || bladeClient;
    const session = await getSession(_client, batch.input.skillId);
    patch({ sessionId: session.sessionId });
    unsubscribe = attachProcessListener(session);
    const response = await sendAndWait(session, buildInterpretationPrompt(batch.data, batch.input));
    const next = applyInterpretation(rule, parseGapResult(response), response);
    next.raw = JSON.stringify({ ...next, raw: undefined });
    patch({ result: next });
    saving = true;
    await dataClient.collection("recommendations").update(rule.recommendation_id, { ...(next.picks.length ? { picks: JSON.stringify(next.picks) } : {}), raw: next.raw });
    await reload();
    addStep("AI 解读已保存到当前推荐记录", "done");
  } catch (error) {
    const note = saving ? "AI 解读已生成，但保存到复盘失败，请重试；规则结果保留" : interpretationError(error);
    patch({ result: { ...state.result, interpretation_status: "failed", interpretation_note: note } });
    addStep(note, "error");
  } finally {
    unsubscribe?.();
    patch({ interpreting: false });
  }
}

// ---------- 供 UI 调用的工具 ----------
export function resetAnalyze() {
  if (state.interpreting) return;
  _currentBatch = null;
  patch({ stage: "idle", steps: [], result: null, error: null });
}
