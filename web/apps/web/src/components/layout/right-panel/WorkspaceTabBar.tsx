import { cn } from "@/lib/utils"
import { Tabs, TabsList, TabsTrigger } from "@blade-hq/ui/composites/tabs"
import { FileText } from "lucide-react"
import type { ComponentType, ReactNode } from "react"
import { resolveTabMeta } from "../FileAreaTabBar"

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
          // 图标与普通聊天的 tab bar 共用同一份定义（resolveTabMeta）：
          // 同一页签两边必须长得一样。files 例外，按调用方给的代码/文件图标。
          const Icon = id === "files" ? FileIcon : (resolveTabMeta(id)?.icon ?? FileText)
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
