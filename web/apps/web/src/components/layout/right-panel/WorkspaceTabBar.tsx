import type { LucideIcon } from "lucide-react"
import { cn } from "@/lib/utils"
import { Tabs, TabsList, TabsTrigger } from "@blade-hq/ui/composites/tabs"
import { FileText } from "lucide-react"
import type { ComponentType, ReactNode } from "react"
import { resolveTabMeta } from "../FileAreaTabBar"

export function WorkspaceTabBar({
  tabs,
  tabIcons,
  tab,
  setTab,
  unreadTabs,
  actions,
  fileIcon: FileIcon,
}: {
  tabs: [string, string][]
  tabIcons?: Record<string, LucideIcon | undefined>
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
      className="workspace-tab-bar flex h-[52px] shrink-0 items-center justify-between gap-3 border-b border-border bg-header-bg px-3"
    >
      <TabsList className="flex min-w-0 items-center gap-1 overflow-x-auto">
        {tabs.map(([id, label]) => {
          // 图标与普通聊天的 tab bar 共用同一份定义（resolveTabMeta）：
          // 同一页签两边必须长得一样。files 例外，按调用方给的代码/文件图标。
          const Icon = tabIcons?.[id] ?? (id === "files" ? FileIcon : resolveTabMeta(id)?.icon ?? FileText)
          const active = tab === id
          return (
            <TabsTrigger
              key={id}
              value={id}
              className={cn(
                "workspace-tab-button relative inline-flex h-[30px] shrink-0 items-center justify-center gap-1.5 rounded-[8px] px-2.5 text-[13px] transition-colors",
                active
                  ? "bg-muted font-medium text-foreground"
                  : "font-normal text-muted-foreground hover:bg-muted/55 hover:text-foreground",
              )}
              title={label}
              aria-label={label}
            >
              <Icon size={15} />
              <span className="workspace-tab-label whitespace-nowrap">{label}</span>
              {unreadTabs?.includes(id) ? (
                <span className="ml-0.5 h-1.5 w-1.5 shrink-0 rounded-full bg-foreground" />
              ) : null}
            </TabsTrigger>
          )
        })}
      </TabsList>
      {actions ? <div className="flex shrink-0 items-center">{actions}</div> : null}
    </Tabs>
  )
}
