import type { ReactNode } from "react"

export function TabBar({
  tabs,
  tab,
  setTab,
  unreadTabs,
  actions,
}: {
  tabs: [string, string][]
  tab: string
  setTab: (tab: string) => void
  unreadTabs?: string[]
  actions?: ReactNode
}) {
  return (
    <div className="flex items-center justify-between border-b border-border bg-card px-3">
      <div className="flex min-w-0 overflow-x-auto">
        {tabs.map(([id, label]) => (
          <button
            key={id}
            type="button"
            onClick={() => setTab(id)}
            className={`relative shrink-0 whitespace-nowrap px-3 py-3 text-[13px] font-semibold transition-colors ${
              tab === id
                ? "text-foreground"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            {label}
            {unreadTabs?.includes(id) ? (
              <span className="absolute right-1.5 top-1.5 h-2 w-2 rounded-full bg-foreground shadow-[0_0_0_3px_hsl(var(--foreground)/0.15)]" />
            ) : null}
            {tab === id && (
              <span className="absolute inset-x-2 bottom-0 h-0.5 bg-primary" />
            )}
          </button>
        ))}
      </div>
      {actions && <div className="flex items-center">{actions}</div>}
    </div>
  )
}
