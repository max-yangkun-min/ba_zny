import { QuotaNotice } from "../security";
import ModalShell from "../components/ModalShell";
import { useEffect, useMemo, useRef, useState } from "react";
import { useAppData, saveToReview, getCompatibleSkills, getDefaultSkill } from "../store";
import { Header, Banner } from "../components/ui";
import SectorTreeSelect from "../components/SectorTreeSelect";
import PickDetail, { buildSixDimRows, buildScoreSnapshot } from "../components/PickDetail";
import type { GapPick, GapResult } from "../types";
import { SECTOR_CATALOG, classifySector, catalogMeta } from "../sector-catalog";
import {
  interpretCurrentRecommendation, runAnalysis, subscribeAnalyze, getAnalyzeState, resetAnalyze,
} from "../utils/analyzeEngine";

// ============ 类型 ============

// 板块池选项（行业/概念含二级 + 自定义）
interface SectorOption {
  name: string;
  cat: "industry" | "concept" | "custom";
  cls: string;   // 所属大分类 key
  top: boolean;  // 顶层板块（一级行业/顶层概念）：整组勾选只勾这些，避免全量过载
}

// 自定义板块持久化键（刷新/重启不丢失）
const LS_CUSTOM_SECTORS = "gap-up.customSectors";
const LS_SELECTED_SECTORS = "gap-up.selectedSectors";
const LS_SELECTED_CATS = "gap-up.selectedCats";
const LS_CUSTOM_CAT_MAP = "gap-up.customCatMap";   // 自定义板块 → 大分类 key（拖拽归类结果）
const LS_EXPANDED_CATS = "gap-up.expandedCats";    // 展开的大分类
// 所选分析 Skill 持久化键（默认 = 当前分析方法 stock-gap-up）
const LS_SELECTED_SKILL = "gap-up.selectedSkill";

// 六维中文名与颜色
export const SIX_DIM_META: Record<string, { label: string; color: string; bg: string }> = {
  tech: { label: "技术", color: "text-ink-600", bg: "bg-ink-50" },
  chip: { label: "筹码", color: "text-ink-600", bg: "bg-ink-50" },
  fund: { label: "资金", color: "text-red-600", bg: "bg-red-50" },
  news: { label: "消息", color: "text-red-600", bg: "bg-red-50" },
  sentiment: { label: "情绪", color: "text-ink-600", bg: "bg-ink-50" },
  sector: { label: "板块", color: "text-green-600", bg: "bg-green-50" },
};

function loadLS(key: string): string[] {
  try {
    const v = localStorage.getItem(key);
    const arr = v ? JSON.parse(v) : [];
    return Array.isArray(arr) ? arr.filter((x) => typeof x === "string") : [];
  } catch { return []; }
}
function saveLS(key: string, arr: string[]) {
  try { localStorage.setItem(key, JSON.stringify(arr)); } catch { /* ignore */ }
}
function loadLSMap(key: string): Record<string, string> {
  try {
    const v = localStorage.getItem(key);
    const o = v ? JSON.parse(v) : {};
    return o && typeof o === "object" ? o : {};
  } catch { return {}; }
}
function saveLSMap(key: string, o: Record<string, string>) {
  try { localStorage.setItem(key, JSON.stringify(o)); } catch { /* ignore */ }
}

// ============ 主页面 ============
export default function RecommendPage() {
  const { skills } = useAppData();
  const [selectedSectors, setSelectedSectors] = useState<string[]>(() => loadLS(LS_SELECTED_SECTORS));
  useEffect(() => { saveLS(LS_SELECTED_SECTORS, selectedSectors); }, [selectedSectors]);
  const [customSectors, setCustomSectors] = useState<string[]>(() => loadLS(LS_CUSTOM_SECTORS));
  const [customCatMap, setCustomCatMap] = useState<Record<string, string>>(() => loadLSMap(LS_CUSTOM_CAT_MAP));
  const [selectedCats, setSelectedCats] = useState<string[]>(() => loadLS(LS_SELECTED_CATS));
  const [expandedCats, setExpandedCats] = useState<Set<string>>(() => {
    const v = loadLS(LS_EXPANDED_CATS);
    return new Set(v.length ? v : ["ai", "tech", "med", "newenergy"]);
  });
  const [search, setSearch] = useState("");
  const [newSector, setNewSector] = useState("");
  const [hotLoading, setHotLoading] = useState(false);
  const [hotInfo, setHotInfo] = useState("");
  const dragName = useRef<string | null>(null);
  const [analyzing, setAnalyzing] = useState(false);
  const [saved, setSaved] = useState(false);
  const [expandedLog, setExpandedLog] = useState(false);
  const [snapshot, setSnapshot] = useState<any>(getAnalyzeState());

  // 可选 Skill（与次日窗口上涨兼容）+ 默认 Skill
  const compatibleSkills = useMemo(() => getCompatibleSkills(skills), [skills]);
  const defaultSkill = useMemo(() => getDefaultSkill(skills), [skills]);
  const [selectedSkill, setSelectedSkill] = useState<string>(() => {
    const v = localStorage.getItem(LS_SELECTED_SKILL);
    return v || "stock-gap-up";
  });
  useEffect(() => {
    if (compatibleSkills.length === 0) return;
    const valid = compatibleSkills.some((s) => s.name === selectedSkill);
    if (!valid) {
      const fallback = defaultSkill?.name ?? compatibleSkills[0]?.name ?? "stock-gap-up";
      setSelectedSkill(fallback);
      try { localStorage.setItem(LS_SELECTED_SKILL, fallback); } catch { /* ignore */ }
    }
  }, [compatibleSkills, selectedSkill, defaultSkill]);
  const selectSkill = (name: string) => {
    setSelectedSkill(name);
    try { localStorage.setItem(LS_SELECTED_SKILL, name); } catch { /* ignore */ }
  };

  // 订阅分析引擎状态（模块级，切页不中断）
  useEffect(() => {
    const unsub = subscribeAnalyze(() => setSnapshot(getAnalyzeState()));
    return unsub;
  }, []);

  useEffect(() => {
    setAnalyzing(
      snapshot.stage === "fetching" || snapshot.stage === "auth" ||
      snapshot.stage === "creating" || snapshot.stage === "analyzing"
    );
    // 分析中/开始新分析 → 重置已保存标记；分析完成 → 引擎已自动写入复盘，标记为已保存
    if (snapshot.stage === "done") setSaved(!!snapshot.result?.recommendation_id);
    else setSaved(false);
  }, [snapshot.stage, snapshot.result?.recommendation_id]);

  const analyzingNow = analyzing;

  // 板块池（THS 行业+概念 全量含二级 + 自定义，按大类分组）
  const sectorOptions = useMemo(() => {
    const map = new Map<string, SectorOption>();
    customSectors.forEach((n) => {
      map.set(n, { name: n, cat: "custom", cls: customCatMap[n] || classifySector(n), top: true });
    });
    return [...map.values()].sort((a, b) => a.cls.localeCompare(b.cls) || a.name.localeCompare(b.name));
  }, [customSectors, customCatMap]);

  // 按大类分组
  const sectorsByCat = useMemo(() => {
    const m = new Map<string, SectorOption[]>();
    sectorOptions.forEach((s) => {
      const arr = m.get(s.cls) ?? [];
      arr.push(s);
      m.set(s.cls, arr);
    });
    return m;
  }, [sectorOptions]);

  // 搜索命中（跨大类）
  const searchHits = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return [];
    return sectorOptions.filter((s) => s.name.toLowerCase().includes(q));
  }, [search, sectorOptions]);

  const toggleSector = (name: string) => {
    setSelectedSectors((p) => {
      const next = p.includes(name) ? p.filter((x) => x !== name) : [...p, name];
      saveLS(LS_SELECTED_SECTORS, next);
      return next;
    });
  };

  // 大类整组勾选/取消：只勾顶层板块（一级行业+顶层概念），二级需展开后单独勾选
  const toggleCat = (key: string) => {
    const members = (sectorsByCat.get(key) ?? []).filter((s) => s.top).map((s) => s.name);
    const isOn = selectedCats.includes(key);
    const nextCats = isOn ? selectedCats.filter((x) => x !== key) : [...selectedCats, key];
    setSelectedCats(nextCats);
    saveLS(LS_SELECTED_CATS, nextCats);
    setSelectedSectors((p) => {
      let next = [...p];
      if (isOn) {
        next = next.filter((x) => !members.includes(x));
      } else {
        members.forEach((m) => { if (!next.includes(m)) next.push(m); });
      }
      saveLS(LS_SELECTED_SECTORS, next);
      return next;
    });
  };

  // 展开/折叠大类
  const toggleExpand = (key: string) => {
    setExpandedCats((p) => {
      const next = new Set(p);
      if (next.has(key)) next.delete(key); else next.add(key);
      saveLS(LS_EXPANDED_CATS, [...next]);
      return next;
    });
  };

  // 全选/清空（全选 = 全部顶层板块，避免二级全量过载）
  const selectAll = () => {
    const tops = sectorOptions.filter((s) => s.top).map((s) => s.name);
    setSelectedSectors(tops);
    setSelectedCats([]);
    saveLS(LS_SELECTED_SECTORS, tops);
    saveLS(LS_SELECTED_CATS, []);
  };
  const clearAll = () => {
    setSelectedSectors([]);
    setSelectedCats([]);
    saveLS(LS_SELECTED_SECTORS, []);
    saveLS(LS_SELECTED_CATS, []);
  };

  // 添加自定义板块（持久化；自动归类到大类）
  const addCustomSector = () => {
    const name = newSector.trim();
    if (!name) return;
    setCustomSectors((p) => {
      const next = p.includes(name) ? p : [...p, name];
      saveLS(LS_CUSTOM_SECTORS, next);
      return next;
    });
    setSelectedSectors((p) => {
      const next = p.includes(name) ? p : [...p, name];
      saveLS(LS_SELECTED_SECTORS, next);
      return next;
    });
    const cls = classifySector(name);
    setHotInfo(`已添加「${name}」→ 自动归入「${catalogMeta(cls).name}」（可拖拽到其他大板块改归属）`);
    setNewSector("");
  };

  // 删除自定义板块（持久化）
  const removeCustomSector = (name: string) => {
    setCustomSectors((p) => {
      const next = p.filter((x) => x !== name);
      saveLS(LS_CUSTOM_SECTORS, next);
      return next;
    });
    setSelectedSectors((p) => {
      const next = p.filter((x) => x !== name);
      saveLS(LS_SELECTED_SECTORS, next);
      return next;
    });
    setCustomCatMap((p) => {
      const next = { ...p };
      delete next[name];
      saveLSMap(LS_CUSTOM_CAT_MAP, next);
      return next;
    });
  };

  // ===== 拖拽：自定义板块 → 大板块归类 =====
  const onDragStartSector = (name: string) => (e: React.DragEvent) => {
    dragName.current = name;
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", name);
  };
  const onDragOverCat = (e: React.DragEvent) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
  };
  const onDropToCat = (catKey: string) => (e: React.DragEvent) => {
    e.preventDefault();
    const name = dragName.current || e.dataTransfer.getData("text/plain");
    dragName.current = null;
    if (!name || !customSectors.includes(name)) return;
    setCustomCatMap((p) => {
      const next = { ...p, [name]: catKey };
      saveLSMap(LS_CUSTOM_CAT_MAP, next);
      return next;
    });
    setHotInfo(`已把「${name}」归入「${catalogMeta(catKey).name}」`);
  };

  // ===== 一键按当日热点选板块（板块资金流主力净流入排序 → 勾选热点大类） =====
  const pickHotSectors = async () => {
    if (hotLoading) return;
    setHotLoading(true);
    setHotInfo("");
    try {
      const opts = { headers: { "Accept": "application/json" } };
      const res = await fetch(`/api/gap-up/sector-flow?fresh=1`, opts);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const list = (await res.json()) || [];
      const flows = Array.isArray(list) ? list : [];
      // 按大类汇总主力净流入（亿）
      const inflowByCat = new Map<string, number>();
      flows.forEach((f: any) => {
        const cls = classifySector(String(f.name || ""));
        const v = Number(f.main_inflow) || 0;
        inflowByCat.set(cls, (inflowByCat.get(cls) || 0) + v);
      });
      const ranked = [...inflowByCat.entries()].sort((a, b) => b[1] - a[1]);
      const hot = ranked.filter(([k]) => k !== "other").slice(0, 3);
      if (hot.length === 0) throw new Error("未识别到热点大类");
      const hotKeys = hot.map(([k]) => k);
      // 整组勾选热点大类的顶层板块
      const membersToAdd: string[] = [];
      hotKeys.forEach((k) => {
        (sectorsByCat.get(k) ?? []).forEach((s) => {
          if (s.top && !membersToAdd.includes(s.name)) membersToAdd.push(s.name);
        });
      });
      setSelectedSectors((p) => {
        const next = [...new Set([...p, ...membersToAdd])];
        saveLS(LS_SELECTED_SECTORS, next);
        return next;
      });
      setSelectedCats(hotKeys);
      saveLS(LS_SELECTED_CATS, hotKeys);
      const names = hotKeys.map((k) => catalogMeta(k).name);
      const flowsText = hot.map(([, v]) => `${(v / 1e8).toFixed(1)}亿`).join(" / ");
      setHotInfo(`⚡ 已按当日主力净流入勾选热点大类：${names.join("、")}（净流入 ${flowsText}），可在下方微调`);
    } catch (e: any) {
      setHotInfo(`⚠ 热点板块获取失败：${e?.message || e}`);
    } finally {
      setHotLoading(false);
    }
  };

  // ===== 一键分析（调用模块级引擎，切页不中断）=====
  // 未选板块时禁止运行：不调 pool-analyze（不扣次），也不输出空仓结果。
  const [sectorMissing, setSectorMissing] = useState(false);
  const onAnalyze = async () => {
    if (analyzingNow || snapshot.interpreting) return;
    if (!selectedSectors.length) {
      setSectorMissing(true);
      setTimeout(() => setSectorMissing(false), 4000); // 提示 4 秒后自动消失
      return;
    }
    resetAnalyze();
    try {
      await runAnalysis({ selectedSectors, skillId: selectedSkill });
    } catch { /* 错误已在引擎里记录 */ }
  };

  const result = snapshot.result as GapResult | null;
  const elapsed = snapshot.elapsedMs ? (snapshot.elapsedMs / 1000).toFixed(1) : null;

  return (
    <div className="space-y-6">
      <QuotaNotice />
      {/* 页面头 */}
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-3xl font-semibold text-ink-900">隔日上涨推荐</h1>
          <p className="text-xs text-ink-500 mt-2">从行业出发，筛选有依据的下一交易日候选。</p>
        </div>
        <div className="text-2xs text-ink-400 text-right shrink-0 pt-2">
          下一交易日 · 收盘策略
        </div>
      </div>

      {/* 演示提示 */}
      <div className="text-xs text-ink-500">
        <span className="text-brand mr-1">●</span>
        公开行情 · 规则引擎六维评分 → 大模型解读；缺失字段显示数据不足
        {elapsed && <span className="text-ink-400"> · 用时 {elapsed}s</span>}
        {snapshot.error && <span className="text-bull ml-2">分析失败：{snapshot.error}</span>}
      </div>

      {/* 行情判断卡（参考稿 01/02）*/}
      <MarketJudgeCard result={result} />

      {/* 筛选区：行业树 + 策略 + 运行推荐 */}
      <div className="card">
        <div className="px-6 py-5 space-y-4">
          <div className="flex flex-wrap items-start gap-6">
            <div className="min-w-0 w-full flex-1">
              <div className="text-xs text-ink-500 mb-2">行业</div>
              <SectorTreeSelect selected={selectedSectors} onChange={setSelectedSectors} />
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-4 pt-4 border-t border-line">
            <div className="flex items-center gap-2">
              <span className="text-xs text-ink-500">分析策略</span>
              <span className="chip chip-bull">隔日精选 v1.3</span>
            </div>
            <div className="flex items-center gap-2">
              <span className="text-xs text-ink-500">Skill</span>
              <select
                className="input !w-auto !py-1.5 !text-xs"
                value={selectedSkill}
                onChange={(e) => selectSkill(e.target.value)}
              >
                {compatibleSkills.length === 0 && <option value="stock-gap-up">stock-gap-up</option>}
                {compatibleSkills.map((s) => (
                  <option key={s.name} value={s.name}>{s.name}</option>
                ))}
              </select>
            </div>
            <div className="ml-auto flex items-center gap-3">
              {result?.picks && (
                <span className="text-2xs text-ink-400">{result.picks.length} 只样本符合筛选</span>
              )}
              {sectorMissing && (
                <span className="text-2xs text-brand font-medium">请先选择板块，再运行推荐</span>
              )}
              <button
                className="btn-primary"
                onClick={onAnalyze}
                disabled={analyzingNow || !selectedSectors.length}
                title={!selectedSectors.length ? "请先选择板块" : undefined}
              >
                {analyzingNow ? "分析中…" : "运行推荐"}
              </button>
            </div>
          </div>
          {!selectedSectors.length && (
            <p className="text-right text-xs text-brand font-medium">
              按钮不可点：请先在上方选择至少一个板块，未选板块时不执行分析、不消耗当日额度
            </p>
          )}
        </div>
      </div>

      {/* 执行过程（折叠） */}
      {(analyzingNow || snapshot.steps.length > 0) && (
        <div className="card">
          <button
            className="w-full px-6 py-4 flex items-center justify-between text-left"
            onClick={() => setExpandedLog(!expandedLog)}
          >
            <span className="text-sm text-ink-900 flex items-center gap-2">
              执行过程
              {analyzingNow && (
                <span className="inline-block w-3 h-3 border-2 border-brand border-t-transparent rounded-full animate-spin" />
              )}
              {snapshot.stage === "done" && <span className="text-bear text-xs">✓ 已完成</span>}
            </span>
            <span className="text-2xs text-ink-400">{expandedLog ? "收起 ▲" : "展开 ▼"}</span>
          </button>
          {expandedLog && (
            <div className="px-6 dataClient-5 space-y-1.5 max-h-72 overflow-y-auto border-t border-line pt-4">
              {snapshot.steps.map((s: any, i: number) => (
                <div key={i} className="text-xs flex items-start gap-3">
                  <span className="text-ink-400 shrink-0 tabular-nums font-mono">
                    {new Date(s.ts).toLocaleTimeString("zh-CN", { hour12: false })}
                  </span>
                  <span
                    className={
                      s.kind === "tool" ? "text-bull"
                      : s.kind === "thinking" ? "text-ink-500"
                      : s.kind === "done" ? "text-bear"
                      : s.kind === "error" ? "text-bull"
                      : "text-ink-700"
                    }
                  >
                    {s.text}
                  </span>
                </div>
              ))}
              {snapshot.steps.length === 0 && <div className="text-xs text-ink-400">等待开始…</div>}
            </div>
          )}
        </div>
      )}

      {/* 候选股票表格 + 推荐依据面板 */}
      <ResultView
        result={result}
        onSaved={() => setSaved(true)}
        saved={saved}
        skillId={selectedSkill}
        analyzing={analyzingNow}
      />
    </div>
  );
}

// ============ 行情判断卡（参考稿：大盘 / 科技综指 + 判断依据弹窗）============
function MarketJudgeCard({ result }: { result: GapResult | null }) {
  const [open, setOpen] = useState(false);
  const [market, setMarket] = useState<any>(null);
  const [marketError, setMarketError] = useState("");
  const refresh = async () => {
    try {
      const r = await fetch("/api/gap-up/market-temp", {cache: "no-store"});
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      setMarket(await r.json()); setMarketError("");
    } catch (e: any) { setMarket(null); setMarketError(`行情获取失败：${e.message}`); }
  };
  useEffect(() => { void refresh(); const f = () => { if (!document.hidden) void refresh(); }; document.addEventListener("visibilitychange", f); return () => document.removeEventListener("visibilitychange", f); }, []);
  const trend = result?.market_trend ?? {level: market?.index_trend, basis: "公开指数日K"};
  const temp = result?.market_temp ?? market ?? {};
  const regime = result?.market_regime ?? "";
  const regimeDesc = result?.market_regime_desc ?? "";

  const regimeLabel =
    regime === "strong" ? "强势" : regime === "weak" ? "弱势" : regime === "volatile" ? "震荡" : "数据不足";

  return (
    <div className="card px-6 py-5">
      <div className="text-xs text-ink-500 mb-3">来源：{market?.source || "—"} · 指数源时间：{market?.indexes?.[0]?.source_time || "—"} · 涨停池源时间：{market?.pool_source_time || "—"}<button className="btn-line ml-2" onClick={refresh}>刷新行情</button>{marketError && <span role="alert">{marketError}</span>}</div>
      <div className="market-overview flex flex-wrap items-center gap-8">
        <div className="min-w-[160px]">
          <div className="text-xs text-ink-400 mb-1">行情判断</div>
          <div className="text-sm text-ink-900">趋势研判 · 公开行情</div>
        </div>
        <div className="min-w-[160px]">
          <div className="text-xs text-ink-400 mb-1">大盘</div>
          <div className="text-sm text-ink-900">{trend.level ?? "—"}</div>
        </div>
        <div className="min-w-[140px]">
          <div className="text-lg font-medium text-ink-900">{regimeLabel}</div>
        </div>
        <div className="min-w-[140px]">
          <div className="text-xs text-ink-400 mb-1">情绪 / 涨停</div>
          <div className="text-sm text-ink-900">
            {temp.level ?? "—"}
            {typeof temp.limit_up_count === "number" && (
              <span className="text-ink-400 ml-1.5 text-xs">{temp.limit_up_count} 家</span>
            )}
          </div>
        </div>
        <div className="ml-auto text-right">
          <div className={`text-sm font-medium ${regime === "weak" ? "text-ink-500" : "text-bull"}`}>
            {regimeDesc || "—"}
          </div>
          <button className="text-xs text-brand hover:underline mt-1" onClick={() => setOpen(true)}>
            查看判断依据
          </button>
        </div>
      </div>

      {open && (
        <ModalShell onClose={() => setOpen(false)} label="行情判断依据" className="max-w-2xl">
            <div className="px-6 py-4 border-b border-line flex items-center justify-between">
              <h3 className="sec-title">行情判断 · 走势依据</h3>
              <button className="text-ink-400 hover:text-ink-900" onClick={() => setOpen(false)}>✕</button>
            </div>
            <div className="px-6 py-5">
              <p className="text-xs text-ink-500 mb-5">
                以下为规则引擎的确定性判断，实时数据接入后按选定指数计算。
              </p>

              <div className="mb-5 dataClient-5 border-b border-line">
                <div className="flex items-center justify-between mb-2">
                  <div className="text-sm font-medium text-ink-900">大盘 / 指数趋势</div>
                  <span className="chip chip-neutral">{trend.level ?? "—"}</span>
                </div>
                <p className="text-xs text-ink-500 leading-relaxed">{trend.basis || "暂无趋势依据。"}</p>
              </div>

              <div className="mb-5 dataClient-5 border-b border-line">
                <div className="flex items-center justify-between mb-2">
                  <div className="text-sm font-medium text-ink-900">情绪与量能</div>
                  <span className="chip chip-neutral">{temp.level ?? "—"}</span>
                </div>
                <p className="text-xs text-ink-500 leading-relaxed">
                  涨停 {temp.limit_up_count ?? "—"} 家
                  {temp.max_boards !== undefined && ` · 最高连板 ${temp.max_boards}`}。
                  情绪与量能影响仓位和风险提示；推荐数量固定3–5只（范围内不足时例外）。
                </p>
              </div>

              <div className="bg-canvas-soft rounded p-4 text-xs text-ink-600 leading-relaxed">
                指数行情缺失或过期时显示「暂不判断」。当前规则只做确定性裁决，不由模型改写结论。
              </div>
            </div>
            <div className="px-6 py-4 border-t border-line text-right">
              <button className="btn-line !text-xs" onClick={() => setOpen(false)}>关闭</button>
            </div>
        </ModalShell>
      )}
    </div>
  );
}

// ============ 六维结构标签（2026-09-13 v73：趋势组 vs 个股组协同/背离） ============

// ============ 六维评分条 ============
// ============ 六维结构标签（2026-09-13 v73：趋势组 vs 个股组协同/背离） ============
const STRUCT_META: Record<string, { label: string; cls: string; title: string }> = {
  resonance: { label: "结构共振", cls: "bg-green-100 text-green-700 border-green-300", title: "趋势(技术/板块)与个股(筹码/资金)相互确认，高质量结构" },
  trend_led_divergence: { label: "⚠ 趋势-个股背离", cls: "bg-red-100 text-red-700 border-red-300", title: "趋势由板块/大盘带起，但个股筹码资金不确认，存在高开低走/次日兑现风险" },
  own_led_divergence: { label: "个股独立", cls: "bg-ink-100 text-ink-700 border-ink-300", title: "个股自身筹码资金强于趋势，需催化确认才能持续" },
  weak_both: { label: "⚠ 趋势个股双弱", cls: "bg-gray-100 text-gray-600 border-gray-300", title: "趋势与个股都弱，无结构优势" },
};

function StructTag({ st }: { st?: GapPick["six_dim_structure"] }) {
  if (!st || !st.relation || st.relation === "neutral") return null;
  const meta = STRUCT_META[st.relation];
  if (!meta) return null;
  const exp = st.exposure || {};
  const parts: string[] = [];
  if ((exp.duration ?? 0) >= 0.5) parts.push("远期故事依赖");
  if ((exp.valuation ?? 0) >= 0.5) parts.push("高估值");
  if ((exp.funding ?? 0) >= 0.5) parts.push("资金链偏弱");
  const tip = `${meta.title}｜趋势组${st.trend ?? "—"} / 个股组${st.own ?? "—"} / 催化组${st.catalyst ?? "—"}｜结构调整${st.adj ?? 0}${parts.length ? "｜环境暴露：" + parts.join("、") : ""}`;
  return (
    <span className={`text-2xs font-bold border rounded px-1.5 py-0.5 ${meta.cls}`} title={tip}>
      {meta.label}
    </span>
  );
}

function SixDimBar({ dims }: { dims: GapPick["six_dim"] }) {
  const keys = ["tech", "chip", "fund", "news", "sentiment", "sector"];
  return (
    <div className="grid grid-cols-3 md:grid-cols-6 gap-1 mt-2">
      {keys.map((k) => {
        const meta = SIX_DIM_META[k];
        const v = dims?.[k];
        const score = typeof v?.score === "number" && isFinite(v.score) ? v.score : null;
        return (
          <div key={k} className={`rounded-md px-1.5 py-1 ${meta.bg}`} title={v?.hits?.join("；") || ""}>
            <div className="text-2xs font-medium text-ink-500">{meta.label}</div>
            <div className={`text-xs font-bold ${score !== null && score >= 60 ? meta.color : "text-ink-400"}`}>{score !== null ? Math.round(score) : "—"}</div>
            <div className="h-1 rounded bg-white/80 overflow-hidden mt-0.5">
              <div className={`h-full ${score !== null && score >= 60 ? "bg-current" : "bg-gray-300"} ${meta.color}`} style={{ width: `${Math.min(100, score ?? 0)}%` }} />
            </div>
          </div>
        );
      })}
    </div>
  );
}

// ============ 结果视图（参考稿：候选表格 + 右侧推荐依据）============
function ResultView({ result, onSaved, saved, skillId, analyzing }: {
  result: GapResult | null; onSaved: () => void; saved: boolean; skillId?: string; analyzing?: boolean;
}) {
  const picks = result?.picks || [];
  const trend = result?.market_trend || {};
  const temp = result?.market_temp || {};
  const isEmpty = result?.action === "空仓" || picks.length === 0;
  const [activeIdx, setActiveIdx] = useState(0);
  const candidatesRef = useRef<HTMLDivElement>(null);
  const detailRef = useRef<HTMLDivElement>(null);
  const choosePick = (index: number) => {
    setActiveIdx(index);
    if (window.matchMedia("(max-width: 1023px)").matches) {
      requestAnimationFrame(() => { detailRef.current?.scrollIntoView({ block: "start" }); detailRef.current?.focus({ preventScroll: true }); });
    }
  };

  const saveRecord = async () => {
    try {
      // A20：保存时冻结评分快照（六维分/总分/有效维度数/概率/契约版本/冻结时间）
      const frozen = picks.map((p) => ({ ...p, score_snapshot: buildScoreSnapshot(p) }));
      await saveToReview({
        date: result?.date || new Date().toLocaleDateString("sv-SE", {timeZone: "Asia/Shanghai"}),
        created_at: new Date().toISOString(),
        picks: JSON.stringify(frozen),
        market_snapshot: JSON.stringify({ ...trend, ...temp }),
        action: result?.action === "空仓" ? "空仓" : "BUY",
        summary: result?.summary,
        raw: result?.raw || "",
        skill_id: skillId || "stock-gap-up",
      });
      onSaved();
    } catch (e) { console.error("添加到复盘失败:", e); }
  };

  const interpretationPanel = (
        <div className="ai-interpretation px-6 py-3 text-xs text-ink-500 border-b border-line">
          <div>{result?.interpretation_note || "解读未生成"}</div>
          <button className="btn-line mt-2" disabled={getAnalyzeState().interpreting || !result?.recommendation_id} onClick={() => void interpretCurrentRecommendation()}>{getAnalyzeState().interpreting ? "AI 解读生成中…" : result?.interpretation_status === "generated" ? "重新生成 AI 解读" : "登录 Blade Agent 生成 AI 解读"}</button>
          {result?.ai_interpretation && <p className="mt-3 whitespace-pre-wrap">{result.ai_interpretation}</p>}
          {picks.map(p => p.ai_interpretation && <p key={p.code} className="mt-3 whitespace-pre-wrap">{p.name}：{p.ai_interpretation}</p>)}
        </div>
  );

  // 未分析
  if (!result && !analyzing) {
    return (
      <div className="card px-6 py-16 text-center">
        <div className="text-sm text-ink-500">选择行业后点击「运行推荐」开始分析</div>
        <div className="text-2xs text-ink-400 mt-2">
          规则引擎分析所选行业实际取得的成分，剔除涨停、ST 与北交所；名单近似或不完整会明确标注
        </div>
      </div>
    );
  }

  if (analyzing) {
    return (
      <div className="card px-6 py-16 text-center">
        <div className="inline-block w-5 h-5 border-2 border-brand border-t-transparent rounded-full animate-spin mb-3" />
        <div className="text-sm text-ink-600">分析中，请稍候…</div>
      </div>
    );
  }

  // 空仓
  if (isEmpty) {
    return (
      <div className="card px-6 py-12 text-center">
        {interpretationPanel}
        <div className="text-base font-medium text-ink-900 mb-2">今日不推荐买入</div>
        <div className="text-xs text-ink-500 max-w-xl mx-auto leading-relaxed">
          {result?.summary || "大盘趋势向下或情绪冰点，隔夜风险大于收益，建议空仓等待趋势修复。"}
        </div>
        {(result?.avoid_list || []).length > 0 && (
          <div className="mt-5 text-left text-xs text-ink-500 space-y-1 max-w-xl mx-auto">
            {(result?.avoid_list || []).map((a, i) => <div key={i}>· {a}</div>)}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="grid xl:grid-cols-[1fr_400px] gap-6 items-start">
      {/* 左：候选股票表格 */}
      <div ref={candidatesRef} className="card scroll-mt-3">
        <div className="px-6 py-4 border-b border-line flex items-center justify-between">
          <h2 className="sec-title">
            候选股票
            <span className="text-ink-400 font-normal ml-2 text-sm">{picks.length}</span>
          </h2>
          <span className="text-2xs text-ink-400">规则快照 · {result?.time ?? "—"}</span>
        </div>

        {interpretationPanel}
        <table className="tbl mobile-stock-list">
          <thead>
            <tr>
              <th className="w-[28%]">股票 / 行业</th>
              <th className="text-right">现价</th>
              <th className="text-right">涨跌幅</th>
              <th className="text-right">策略评分</th>
              <th className="text-right w-[70px]">依据</th>
            </tr>
          </thead>
          <tbody>
            {picks.map((p, i) => {
              const active = i === activeIdx;
              // A20：候选表评分列=六维合计（仅有效维度；缺失不计分），与右侧依据面板同源
              const { total, validCount } = buildSixDimRows(p);
              const pctNum = typeof p.gap_prob === "number" ? p.gap_prob : null;
              return (
                <tr
                  key={p.code}
                  className={`cursor-pointer ${active ? "row-hot bg-brand-soft/40" : ""}`}
                  tabIndex={0}
                  aria-label={`查看${p.name}推荐依据`}
                  onKeyDown={e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); choosePick(i); } }}
                  onClick={() => choosePick(i)}
                >
                  <td data-label="股票 / 行业">
                    <div className="text-sm font-medium text-ink-900">{p.name}</div>
                    <div className="text-2xs text-ink-400 mt-0.5">
                      {p.code} · {p.sector || "—"}
                    </div>
                  </td>
                  <td data-label="现价" className="text-right tabular-nums">
                    {typeof (p as any).last_price === "number" ? (p as any).last_price.toFixed(2) : "—"}
                  </td>
                  <td data-label="涨跌幅" className="text-right tabular-nums">
                    {typeof p.change_pct === "number" ? <span>{p.change_pct >= 0 ? "+" : ""}{p.change_pct.toFixed(2)}%</span> : "—"}
                  </td>
                  <td data-label="策略评分" className="text-right">
                    {total !== null ? (
                      <>
                        <div className="text-lg font-semibold tabular-nums text-ink-900">{total}</div>
                        <div className="text-2xs text-ink-400">{validCount}/6 维</div>
                      </>
                    ) : (
                      <span className="text-xs text-ink-400">数据不足</span>
                    )}
                  </td>
                  <td data-label="查看依据" className="text-right text-2xs text-ink-400">查看六维 →</td>
                </tr>
              );
            })}
          </tbody>
        </table>

        {/* 底部说明 */}
        <div className="px-6 py-4 border-t border-line flex items-center justify-between text-2xs text-ink-400">
          <span>六维合计（仅有效维度）· 缺失显示「数据不足」</span>
          <span>概率为规则引擎估计，未经回测校准</span>
        </div>

        {/* 保存到复盘 */}
        <div className="px-6 py-4 border-t border-line flex items-center justify-between gap-4 bg-canvas-soft">
          <div>
            <div className="text-sm text-ink-900">推荐有依据，也要有复盘</div>
            <div className="text-2xs text-ink-400 mt-1">保存推荐时的规则、分数和证据，核对下一交易日结果。</div>
          </div>
          <button className="btn-line !text-xs shrink-0" onClick={saveRecord} disabled={saved}>
            {saved ? "✓ 已保存" : "查看复盘"}
          </button>
        </div>
      </div>

      {/* 右：推荐依据面板 */}
      <div ref={detailRef} tabIndex={-1} aria-label="当前股票推荐依据" className="scroll-mt-3 outline-none">
        <button className="btn-line mb-3 lg:hidden" onClick={() => candidatesRef.current?.scrollIntoView({ block: "start" })}>← 返回候选股票</button>
        <PickDetail pick={picks[activeIdx] ?? null} />
      </div>
    </div>
  );
}

// ============ 六维评分条 ============
