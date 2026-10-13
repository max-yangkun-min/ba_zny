import type { ReactNode } from "react";

// ============================================================
// 通用 UI 组件（2026-10-07 排版优化）
// 设计原则：清晰的字号层级 + 克制的留白 + 红黑白三色
//   页面标题 24px / 区块标题 17px / 正文 14px / 辅助 13px / 标注 12px
// ============================================================

/** 页面头部 */
export function Header({ title, sub, action }: { title: string; sub?: string; action?: ReactNode }) {
  return (
    <div className="flex flex-col md:flex-row md:items-start md:justify-between gap-4 dataClient-1">
      <div className="min-w-0">
        <h1 className="text-2xl font-semibold text-ink-900 tracking-tight">{title}</h1>
        {sub && (
          <p className="text-xs text-ink-500 mt-1.5 max-w-3xl leading-relaxed">{sub}</p>
        )}
      </div>
      {action && <div className="shrink-0 flex flex-wrap gap-2">{action}</div>}
    </div>
  );
}

/** 区块标题（卡片内小节） */
export function SectionTitle({ children, extra }: { children: ReactNode; extra?: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3 mb-3">
      <h2 className="text-lg font-semibold text-ink-900">{children}</h2>
      {extra && <div className="text-2xs text-ink-500 shrink-0">{extra}</div>}
    </div>
  );
}

/** 提示条 */
export function Banner({ kind, text }: { kind: "info" | "error" | "success" | "warning"; text: string }) {
  const tone =
    kind === "error" ? "bg-red-50 text-red-700 border-red-200"
    : kind === "success" ? "bg-green-50 text-green-700 border-green-200"
    : kind === "warning" ? "bg-red-50 text-red-700 border-red-200"
    : "bg-canvas-soft text-ink-700 border-line";
  return (
    <div className={`text-xs px-3.5 py-2.5 rounded border leading-relaxed ${tone}`}>{text}</div>
  );
}

/** 空状态 */
export function Empty({ text, hint }: { text: string; hint?: string }) {
  return (
    <div className="py-12 text-center">
      <div className="text-sm text-ink-700">{text}</div>
      {hint && <div className="text-2xs text-ink-400 mt-1.5">{hint}</div>}
    </div>
  );
}

/** 数据指标（用于关键数字展示，等宽字体对齐） */
export function Metric({ label, value, tone }: { label: string; value: ReactNode; tone?: "bull" | "bear" | "default" }) {
  const color = tone === "bull" ? "text-bull" : tone === "bear" ? "text-bear" : "text-ink-900";
  return (
    <div>
      <div className="text-2xs text-ink-500 mb-1">{label}</div>
      <div className={`text-xl font-semibold font-mono tabular-nums ${color}`}>{value}</div>
    </div>
  );
}
