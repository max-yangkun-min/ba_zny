import type { LucideIcon } from "lucide-react"
import type { ReactNode } from "react"

export function TabBar({
  tabs,
  tabIcons,
  tab,
  setTab,
  unreadTabs,
  actions,
}: {
  tabs: [string, string][]
  tabIcons?: Record<string, LucideIcon | undefined>
  tab: string
  setTab: (tab: string) => void
  unreadTabs?: string[]
  actions?: ReactNode
}) {
  return (
    <div className="flex h-[52px] shrink-0 items-center justify-between border-b border-border bg-header-bg px-3">
      <div className="flex min-w-0 items-center gap-1 overflow-x-auto">
        {tabs.map(([id, label]) => {
          const Icon = tabIcons?.[id]
          return (
            <button
              key={id}
              type="button"
              onClick={() => setTab(id)}
              className={`relative inline-flex h-[30px] shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[8px] px-2.5 text-[13px] transition-colors ${
                tab === id
                  ? "bg-muted font-medium text-foreground"
                  : "font-normal text-muted-foreground hover:bg-muted/55 hover:text-foreground"
              }`}
            >
              {Icon ? <Icon size={15} aria-hidden="true" /> : null}
              {label}
              {unreadTabs?.includes(id) ? (
                <span className="ml-0.5 h-1.5 w-1.5 rounded-full bg-foreground" />
              ) : null}
            </button>
          )
        })}
      </div>
      {actions && <div className="flex items-center">{actions}</div>}
    </div>
  )
}
