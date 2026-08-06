import { cn } from "@/agent"
import type { SolutionAppUiConfig } from "@/agent"
import { useLocation } from "wouter"

export function SolutionAppHeader({
  uiConfig,
  title,
  backTo,
  status,
  rightSlot,
}: {
  uiConfig: SolutionAppUiConfig
  title: string
  backTo?: string
  status?: "running" | "idle"
  rightSlot?: React.ReactNode
}) {
  const [, navigate] = useLocation()
  const { branding } = uiConfig

  return (
    <header className="flex h-14 shrink-0 items-center justify-between border-b border-border bg-background px-6">
      <div className="flex items-center gap-4">
        <button
          type="button"
          className="flex items-center gap-2.5 rounded-lg transition hover:opacity-80"
          onClick={() => backTo && navigate(backTo)}
          disabled={!backTo}
        >
          <div
            className={cn(
              "flex h-8 w-8 items-center justify-center rounded-lg text-xs font-semibold",
              branding.icon_gradient
                ? `bg-gradient-to-br ${branding.icon_gradient} text-white`
                : "bg-primary text-primary-foreground",
            )}
          >
            {branding.icon_text}
          </div>
          <div className="text-left">
            <div className="text-sm font-semibold tracking-wide text-foreground">{branding.name}</div>
            {branding.subtitle && <div className="text-[10px] text-muted-foreground">{branding.subtitle}</div>}
          </div>
        </button>
        <div className="mx-1 h-7 w-px bg-border" />
        {backTo && (
          <button type="button" onClick={() => navigate(backTo)} className="text-muted-foreground transition hover:text-foreground">
            <svg aria-hidden="true" className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
            </svg>
          </button>
        )}
        <h1 className="text-sm font-semibold text-foreground">{title}</h1>
      </div>
      <div className="flex items-center gap-3">
        {status === "running" && (
          <span className="flex items-center gap-1 rounded-full border border-blue-200 bg-blue-50 px-2 py-0.5 text-[0.65rem] font-medium text-blue-600 dark:border-blue-800 dark:bg-blue-950/50 dark:text-blue-400">
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-blue-500" />
            运行中
          </span>
        )}
        {rightSlot}
      </div>
    </header>
  )
}
