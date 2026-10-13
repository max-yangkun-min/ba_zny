// ============================================================
// 板块下拉树选择器（一级行业 → 二级细分）
// ------------------------------------------------------------
// 2026-10-07 用户重构要求：
//   - 板块严格对应同花顺行业分类（非概念）
//   - 有细分的作为下级，下拉式选择
//   - 红黑白三色，简洁不花哨
// ============================================================

import { useState, useRef, useEffect, useMemo } from "react";
import { useDialogFocus } from "./ModalShell";
import { type SectorNode } from "../sector-tree";

interface Props {
  /** 已选中的板块名（含一级和二级） */
  selected: string[];
  onChange: (next: string[]) => void;
}

export default function SectorTreeSelect({ selected, onChange }: Props) {
  const [open, setOpen] = useState(false);
  const sheetRef = useDialogFocus(open && window.matchMedia("(max-width: 1023px)").matches, () => setOpen(false));
  const [keyword, setKeyword] = useState("");
  const [expanded, setExpanded] = useState<string[]>([]);
  const boxRef = useRef<HTMLDivElement>(null);

  const [tree, setTree] = useState<SectorNode[]>([]);
  const [error, setError] = useState("");
  const [selectionNotice, setSelectionNotice] = useState("");
  const refresh = async () => {
    try {
      const r = await fetch("/api/gap-up/industry-tree", {cache: "no-store"});
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const d = await r.json();
      if (d.data_insufficient) throw new Error(d.reason || "目录数据不足");
      setTree(d.groups || d.nodes || []); setError("");
      const valid = new Set<string>((d.nodes || []).map((n: any) => n.name));
      const next = selected.filter((name) => valid.has(name));
      if (next.length !== selected.length) {
        onChange(next);
        setSelectionNotice(`已移除 ${selected.length - next.length} 个不属于当前行业目录的历史选择，请重新选择行业。`);
      }
    } catch (e: any) {
      setTree([]);
      const msg = String(e?.message || "");
      setError(
        msg.includes("403")
          ? "行业目录源暂时被拒（403）。服务端会在 10 分钟后自动重试；您也可点上方「重试」或稍后再来。请稍后重试。"
          : `行业目录数据不足：${msg}`
      );
    }
  };
  useEffect(() => { void refresh(); }, []);
  const stats = { lv1: tree.length, lv2: tree.reduce((n, s) => n + (s.children?.length || 0), 0) };

  // 点击外部关闭
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, [open]);

  const toggleLeaf = (name: string) => {
    onChange(selected.includes(name) ? selected.filter((x) => x !== name) : [...selected, name]);
  };

  /** 整组勾选/取消：含一级名 + 其所有二级 */
  const toggleGroup = (lv1: string, children?: string[]) => {
    const all = children?.length ? children : [lv1];
    const isOn = all.every((x) => selected.includes(x));
    if (isOn) {
      onChange(selected.filter((x) => !all.includes(x)));
    } else {
      onChange(Array.from(new Set([...selected, ...all])));
    }
  };

  const toggleExpand = (name: string) => {
    setExpanded((p) => (p.includes(name) ? p.filter((x) => x !== name) : [...p, name]));
  };

  // 搜索过滤：命中一级名或二级名
  const filtered = useMemo(() => {
    const kw = keyword.trim().toLowerCase();
    if (!kw) return tree;
    return tree
      .map((n) => {
        const hitLv1 = n.name.toLowerCase().includes(kw);
        const kids = (n.children ?? []).filter((c) => c.toLowerCase().includes(kw));
        if (hitLv1) return n;
        if (kids.length) return { ...n, children: kids };
        return null;
      })
      .filter(Boolean) as typeof tree;
  }, [keyword, tree]);

  // 搜索时自动展开命中的组
  useEffect(() => {
    if (keyword.trim()) setExpanded(filtered.map((n) => n.name));
  }, [keyword, filtered]);

  return (
    <div className={`relative ${open ? "sector-open" : ""}`} ref={boxRef}>
      {/* 触发按钮 */}
      <button
        type="button"
        className="w-full flex items-center justify-between px-3 py-2 text-sm bg-white border border-line rounded hover:border-ink-300 transition-colors"
        aria-expanded={open}
        aria-controls="sector-picker"
        onClick={() => setOpen((v) => !v)}
      >
        <span className="text-left">
          {selected.length === 0 ? (
            <span className="text-ink-500">选择板块（必须明确选择）</span>
          ) : (
            <span className="text-ink-900">
              已选 <b className="text-brand">{selected.length}</b> 个板块
              <span className="text-ink-500 ml-2 text-xs">
                {selected.slice(0, 3).join("、")}
                {selected.length > 3 ? ` 等 ${selected.length} 个` : ""}
              </span>
            </span>
          )}
        </span>
        <span className="text-ink-400 text-xs shrink-0 ml-2">{open ? "▲" : "▼"}</span>
      </button>

      {/* 下拉面板 */}
      {open && (
        <>
        <button type="button" className="sector-backdrop lg:hidden" aria-label="关闭行业选择" onClick={() => setOpen(false)} />
        <div id="sector-picker" ref={sheetRef} tabIndex={-1} role="dialog" aria-label="选择行业板块" className="sector-picker absolute z-40 left-0 right-0 mt-1 bg-white border border-line rounded shadow-card max-h-[420px] overflow-hidden flex flex-col">
          {/* 搜索 + 工具 */}
          <div className="p-2 border-b border-line space-y-2 shrink-0">
            <input
              className="input !text-xs"
              placeholder="搜索板块（如：半导体、创新药、光伏）"
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
            />
            <div className="flex items-center gap-2 text-2xs">
              <span className="text-ink-500">
                {stats.lv1} 个分组 · {stats.lv2} 个行业
              </span>
              <button
                type="button"
                className="ml-auto text-brand hover:underline"
                onClick={() => onChange([])}
              >
                清空
              </button>
            </div>
          </div>

          {/* 列表 */}
          <div className="overflow-y-auto flex-1">
            {filtered.length === 0 && (
              <div className="p-4 text-xs text-ink-500 text-center">无匹配板块</div>
            )}
            {filtered.map((node) => {
              const kids = node.children ?? [];
              const isOpen = expanded.includes(node.name);
              const groupAll = kids.length ? kids : [node.name];
              const picked = groupAll.filter((x) => selected.includes(x)).length;
              const groupOn = picked === groupAll.length && groupAll.length > 0;

              return (
                <div key={node.name} className="border-b border-line/60 last:border-b-0">
                  {/* 一级行 */}
                  <div className="flex items-center gap-2 px-3 py-2 hover:bg-canvas-sunk">
                    {kids.length > 0 ? (
                      <button
                        type="button"
                        className="w-4 text-ink-400 text-2xs shrink-0"
                        onClick={() => toggleExpand(node.name)}
                        aria-label={isOpen ? "收起" : "展开"}
                      >
                        {isOpen ? "▼" : "▶"}
                      </button>
                    ) : (
                      <span className="w-4 shrink-0" />
                    )}

                    <button
                      type="button"
                      className={`w-4 h-4 shrink-0 border rounded-sm flex items-center justify-center text-2xs ${
                        groupOn
                          ? "bg-brand border-brand text-white"
                          : picked > 0
                          ? "bg-brand-soft border-brand text-brand"
                          : "border-ink-300 bg-white"
                      }`}
                      onClick={() => toggleGroup(node.name, kids)}
                      aria-label={`整组选择${node.name}`}
                      aria-pressed={groupOn ? true : picked > 0 ? "mixed" : false}
                    >
                      <span className="relative z-10">{groupOn ? "✓" : picked > 0 ? "−" : ""}</span>
                    </button>

                    <button
                      type="button"
                      className="flex-1 text-left text-sm text-ink-900 font-medium"
                      onClick={() => (kids.length ? toggleExpand(node.name) : toggleLeaf(node.name))}
                    >
                      {node.name}
                    </button>

                    {kids.length > 0 && (
                      <span className="text-2xs text-ink-400 shrink-0">{kids.length} 个细分</span>
                    )}
                  </div>

                  {/* 二级行 */}
                  {isOpen && kids.length > 0 && (
                    <div className="pl-9 pr-3 dataClient-2 flex flex-wrap gap-1.5">
                      {kids.map((k) => {
                        const on = selected.includes(k);
                        return (
                          <button
                            key={k}
                            type="button"
                            className={`px-2 py-0.5 text-2xs rounded border transition-colors ${
                              on
                                ? "bg-brand text-white border-brand"
                                : "bg-white text-ink-700 border-line hover:border-ink-300"
                            }`}
                            onClick={() => toggleLeaf(k)}
                          >
                            {k}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {/* 底部 */}
          <div className="px-3 py-2 border-t border-line bg-canvas-sunk flex items-center gap-2 shrink-0">
            <span className="text-2xs text-ink-500">
              按同花顺行业分组；成分来源见分析结果
            </span>
            <button
              type="button"
              className="ml-auto btn-primary !text-xs !py-1"
              onClick={() => setOpen(false)}
            >
              完成
            </button>
          </div>
        </div>
        </>
      )}

      {selectionNotice && <div role="status" className="mt-2 text-xs text-ink-500">{selectionNotice}</div>}
      {error && <div role="alert" className="mt-2 text-xs text-brand">{error}<button className="btn-line ml-2" onClick={refresh}>重试</button></div>}
      {/* 已选标签（面板外速览） */}
      {selected.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-1">
          {selected.map((s) => (
            <span
              key={s}
              className="inline-flex items-center gap-1 px-1.5 py-0.5 text-2xs rounded bg-brand-soft text-brand border border-red-200"
            >
              {s}
              <button type="button" className="hover:text-brand-dark font-bold" aria-label={`移除${s}`} onClick={() => toggleLeaf(s)}>
                ×
              </button>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
