import { cn } from "@/lib/utils"
import {
  Code2,
  Database,
  Globe,
  Kanban,
  ListChecks,
  Monitor,
  MonitorPlay,
  Package,
  PieChart,
  Settings,
  WandSparkles,
} from "lucide-react"
import type { LucideIcon } from "lucide-react"

export type FileAreaTab =
  | "plan"
  | "preview"
  | "code"
  | "browser"
  | "app-mirror"
  | "elite-design"
  | "board"
  | "dashboard"
  | "database"
  | "storage"
  | "settings"

const TAB_META: Record<FileAreaTab, { label: string; icon: LucideIcon }> = {
  plan: { label: "规划", icon: ListChecks },
  preview: { label: "预览", icon: MonitorPlay },
  code: { label: "代码", icon: Code2 },
  browser: { label: "浏览器", icon: Globe },
  "app-mirror": { label: "电脑镜像", icon: Monitor },
  "elite-design": { label: "专业设计", icon: WandSparkles },
  // 文案和 /p/ 页那个页签保持一致，同一块面板不该有两个名字。
  board: { label: "任务进度", icon: Kanban },
  dashboard: { label: "仪表盘", icon: PieChart },
  database: { label: "数据库", icon: Database },
  storage: { label: "文件存储", icon: Package },
  settings: { label: "设置", icon: Settings },
}

/**
 * 文件区顶栏：选中项显示「图标 + 文字」，未选中只显示图标。
 */
export function FileAreaTabBar({
  tabs,
  activeTab,
  onSelect,
  unreadTabs,
  runningTabs,
  actions,
}: {
  tabs: FileAreaTab[]
  activeTab: FileAreaTab
  onSelect: (tab: FileAreaTab) => void
  /** 有未读内容的页签（如面板折叠期间产生的新文件），显示提示圆点。 */
  unreadTabs?: FileAreaTab[]
  /** 正在后台运行的页签，显示右上角运行点。 */
  runningTabs?: FileAreaTab[]
  actions?: React.ReactNode
}) {
  return (
    <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[hsl(var(--border))] bg-[hsl(var(--card))] px-2 py-2">
      <div className="flex min-w-0 items-center gap-1.5 overflow-x-auto">
        {tabs.map((tab) => {
          const { label, icon: Icon } = TAB_META[tab]
          const active = tab === activeTab
          const unread = !active && Boolean(unreadTabs?.includes(tab))
          const running = Boolean(runningTabs?.includes(tab))

          return (
            <button
              key={tab}
              type="button"
              onClick={() => onSelect(tab)}
              title={label}
              aria-label={label}
              aria-pressed={active}
              className={cn(
                "relative flex h-9 shrink-0 items-center justify-center gap-1.5 rounded-[10px] border text-[13px] font-medium transition-colors",
                active
                  ? "border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3.5 text-[hsl(var(--foreground))]"
                  : "w-9 border-[hsl(var(--border))] text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]",
              )}
            >
              <Icon size={16} aria-hidden="true" />
              {active ? <span>{label}</span> : null}
              {running ? (
                <span
                  className="absolute right-1 top-1 h-2 w-2 rounded-full bg-emerald-500 shadow-[0_0_0_3px_rgba(16,185,129,0.18)]"
                  aria-label="运行中"
                >
                  <span className="absolute inset-0 rounded-full bg-emerald-500 opacity-70 animate-ping" />
                </span>
              ) : unread ? (
                <span
                  className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-[hsl(var(--primary))]"
                  aria-hidden="true"
                />
              ) : null}
            </button>
          )
        })}
      </div>
      {actions ? <div className="flex shrink-0 items-center">{actions}</div> : null}
    </div>
  )
}

export function FileAreaPlaceholder({ tab }: { tab: FileAreaTab }) {
  const { label, icon: Icon } = TAB_META[tab]

  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
      <div className="flex h-11 w-11 items-center justify-center rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] text-[hsl(var(--muted-foreground))]">
        <Icon size={18} aria-hidden="true" />
      </div>
      <div>
        <p className="text-sm font-medium text-[hsl(var(--foreground))]">{label}</p>
        <p className="mt-1 text-xs leading-5 text-[hsl(var(--muted-foreground))]">功能还在开发中，敬请期待。</p>
      </div>
    </div>
  )
}
