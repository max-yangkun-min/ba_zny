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

export const consoleSelectTriggerClass =
  "!h-auto rounded-[6px] border-[var(--console-line)] bg-[var(--console-paper)] px-[10px] py-[7px] focus-visible:border-[var(--console-line)] focus-visible:ring-0 dark:bg-[var(--console-paper)] dark:hover:bg-[var(--console-paper)]"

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
