import { cn } from "@/lib/utils"
import { Tabs, TabsList, TabsTrigger } from "@blade-hq/ui/composites/tabs"
import { FileText, Globe, History, Kanban, Monitor, UserCheck, Users } from "lucide-react"
import type { ComponentType, ReactNode } from "react"

const WORKSPACE_TAB_ICONS: Record<string, ComponentType<{ size?: number }>> = {
  "vibe-preview": Monitor,
  // 和普通对话页那套页签栏用同一个图标：History 是带箭头的时钟、Clock3 是时钟，
  // 两个挤在一起分不出来，而「版本记录」就在旁边。
  board: Kanban,
  "my-tasks": UserCheck,
  git: History,
  browser: Globe,
  "app-mirror": Monitor,
  members: Users,
}

export function WorkspaceTabBar({
  tabs,
  tab,
  setTab,
  unreadTabs,
  actions,
  fileIcon: FileIcon,
}: {
  tabs: [string, string][]
  tab: string
  setTab: (tab: string) => void
  unreadTabs?: string[]
  actions?: ReactNode
  fileIcon: ComponentType<{ size?: number }>
}) {
  return (
    <Tabs
      value={tab}
      onValueChange={setTab}
      className="workspace-tab-bar flex h-14 shrink-0 items-center justify-between gap-3 border-b border-border bg-card px-3"
    >
      <TabsList className="flex min-w-0 items-center gap-1 overflow-x-auto">
        {tabs.map(([id, label]) => {
          const Icon = id === "files" ? FileIcon : WORKSPACE_TAB_ICONS[id] ?? FileText
          const active = tab === id
          return (
            <TabsTrigger
              key={id}
              value={id}
              className={cn(
                "workspace-tab-button relative inline-flex h-9 shrink-0 items-center justify-center gap-1.5 rounded-lg border text-xs transition-colors",
                active
                  ? "border-border bg-background px-3 font-medium text-foreground"
                  : "w-9 border-transparent text-muted-foreground hover:bg-muted hover:text-foreground",
              )}
              title={label}
              aria-label={label}
            >
              <Icon size={16} />
              {active ? <span className="workspace-tab-label">{label}</span> : null}
              {unreadTabs?.includes(id) ? (
                <span className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-foreground" />
              ) : null}
            </TabsTrigger>
          )
        })}
      </TabsList>
      {actions ? <div className="flex shrink-0 items-center">{actions}</div> : null}
    </Tabs>
  )
}
