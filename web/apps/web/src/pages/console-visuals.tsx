import type { ReactNode } from "react"
export const number = (value: number | null | undefined, digits = 0) =>
  value == null
    ? "—"
    : value.toLocaleString("zh-CN", { maximumFractionDigits: digits })
export const bytes = (value: number | null | undefined) =>
  value == null
    ? "—"
    : value >= 1024 ** 3
      ? `${number(value / 1024 ** 3, 1)} GB`
      : value >= 1024 ** 2
        ? `${number(value / 1024 ** 2, 1)} MB`
        : `${number(value / 1024, 1)} KB`
export const clock = (value?: string) =>
  !value || value.startsWith("0001")
    ? "等待采集"
    : new Date(value).toLocaleTimeString("zh-CN", { hour12: false })

// 工具栏下拉框对齐原生 select 的外观（.console-toolbar select：内边距 7px 10px、1px 描边、6px 圆角、纸面底色）。
// 字体、颜色与聚焦描边由 session-console.css 的 `.session-console button` 规则继承，这里只覆盖盒模型与配色。
export const consoleSelectTriggerClass =
  "!h-auto rounded-[6px] border-[var(--console-line)] bg-[var(--console-paper)] px-[10px] py-[7px] focus-visible:border-[var(--console-line)] focus-visible:ring-0 dark:bg-[var(--console-paper)] dark:hover:bg-[var(--console-paper)]"

// Changed digits roll into the real sample; unchanged digits remain still.
export function RollingNumber({ value }: { value: string }) {
  return (
    <span className="console-number" aria-label={value}>
      <span aria-hidden="true">
        {Array.from(value, (digit, index) => (
          <span className="console-digit-slot" key={`${value.length - index}`}>
            <span className="console-digit" key={digit}>
              {digit}
            </span>
          </span>
        ))}
      </span>
    </span>
  )
}

export function MonitorHousing({
  children,
  actions,
}: { children: ReactNode; actions?: ReactNode }) {
  return (
    <>
      <div className="computer-frame">
        <div className="computer-display">{children}</div>
        <div className="computer-chin" aria-hidden="true" />
        {actions}
      </div>
      <div className="computer-stand" aria-hidden="true" />
    </>
  )
}
