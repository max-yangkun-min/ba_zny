import { cn } from "@/lib/utils"
import { Tabs, TabsList, TabsTrigger } from "@blade-hq/ui/composites/tabs"
import {
  Code2,
  Database,
  Globe,
  History,
  Kanban,
  ListChecks,
  ListTree,
  MonitorPlay,
  Package,
  PieChart,
  Settings,
  Smartphone,
  UserCheck,
  Users,
} from "lucide-react"
import type { LucideIcon } from "lucide-react"

export type FileAreaTab =
  | "plan"
  | "preview"
  | "code"
  | "browser"
  | "phone"
  | "board"
  | "outline"
  | "dashboard"
  | "database"
  | "storage"
  | "settings"

const TAB_META: Record<FileAreaTab, { label: string; icon: LucideIcon }> = {
  plan: { label: "规划", icon: ListChecks },
  preview: { label: "预览", icon: MonitorPlay },
  code: { label: "原文", icon: Code2 },
  browser: { label: "浏览器", icon: Globe },
  phone: { label: "手机", icon: Smartphone },
  board: { label: "任务进度", icon: Kanban },
  outline: { label: "脉络", icon: ListTree },
  dashboard: { label: "仪表盘", icon: PieChart },
  database: { label: "数据库", icon: Database },
  storage: { label: "文件存储", icon: Package },
  settings: { label: "设置", icon: Settings },
}

/**
 * 软件工厂的侧栏页签用同一套图标：它比普通聊天多几个 id（版本记录/我的任务/
 * 成员/应用预览），其余（预览、文件、脉络、浏览器、任务进度）必须和聊天一致——
 * 两套 tab bar 各维护一份图标，就会同一个页签在两边长得不一样。
 */
const WORKSPACE_ONLY_TAB_META: Record<string, { label: string; icon: LucideIcon }> = {
  "vibe-preview": { label: "预览", icon: MonitorPlay },
  "my-tasks": { label: "我的任务", icon: UserCheck },
  git: { label: "版本记录", icon: History },
  members: { label: "成员", icon: Users },
}

/** 按页签 id 取图标与文案；两个 tab bar 共用，保证同一页签图标一致。 */
export function resolveTabMeta(id: string): { label: string; icon: LucideIcon } | null {
  if (id in TAB_META) return TAB_META[id as FileAreaTab]
  return WORKSPACE_ONLY_TAB_META[id] ?? null
}

export function FileAreaTabBar({
  tabs,
  presentation,
  activeTab,
  onSelect,
  unreadTabs,
  runningTabs,
  actions,
}: {
  tabs: FileAreaTab[]
  presentation?: Partial<Record<FileAreaTab, { label?: string; icon?: LucideIcon }>>
  activeTab: FileAreaTab
  onSelect: (tab: FileAreaTab) => void
  unreadTabs?: FileAreaTab[]
  runningTabs?: FileAreaTab[]
  actions?: React.ReactNode
}) {
  return (
    <Tabs
      value={activeTab}
      onValueChange={(value) => onSelect(value as FileAreaTab)}
      className="flex h-[52px] shrink-0 items-center justify-between gap-2 border-b border-border bg-header-bg px-3"
    >
      <TabsList className="flex min-w-0 items-center gap-1 overflow-x-auto">
        {tabs.map((tab) => {
          const label = presentation?.[tab]?.label ?? TAB_META[tab].label
          const Icon = presentation?.[tab]?.icon ?? TAB_META[tab].icon
          const active = tab === activeTab
          const unread = !active && Boolean(unreadTabs?.includes(tab))
          const running = Boolean(runningTabs?.includes(tab))

          return (
            <TabsTrigger
              key={tab}
              value={tab}
              title={label}
              aria-label={label}
              className={cn(
                "relative inline-flex h-[30px] shrink-0 items-center justify-center gap-1.5 rounded-[8px] px-2.5 text-[13px] transition-colors",
                active
                  ? "bg-muted font-medium text-foreground"
                  : "font-normal text-muted-foreground hover:bg-muted/55 hover:text-foreground",
              )}
            >
              <Icon size={15} strokeWidth={active ? 2 : 1.75} aria-hidden="true" />
              <span className="whitespace-nowrap">{label}</span>
              {running ? (
                <span
                  className="ml-0.5 relative flex h-2 w-2 shrink-0 rounded-full bg-emerald-500 shadow-[0_0_0_3px_rgba(16,185,129,0.18)]"
                  aria-label="运行中"
                >
                  <span className="absolute inset-0 rounded-full bg-emerald-500 opacity-70 animate-ping" />
                </span>
              ) : unread ? (
                <span
                  className="ml-0.5 h-1.5 w-1.5 shrink-0 rounded-full bg-primary"
                  aria-hidden="true"
                />
              ) : null}
            </TabsTrigger>
          )
        })}
      </TabsList>
      {actions ? <div className="flex shrink-0 items-center">{actions}</div> : null}
    </Tabs>
  )
}

export function FileAreaPlaceholder({ tab }: { tab: FileAreaTab }) {
  const { label, icon: Icon } = TAB_META[tab]

  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
      <div className="flex h-11 w-11 items-center justify-center rounded-2xl border border-border bg-card text-muted-foreground">
        <Icon size={18} aria-hidden="true" />
      </div>
      <div>
        <p className="text-sm font-medium text-foreground">{label}</p>
        <p className="mt-1 text-xs leading-5 text-muted-foreground">功能还在开发中，敬请期待。</p>
      </div>
    </div>
  )
}
