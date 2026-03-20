import { cn } from "@agent/core"
import type { SessionInfo } from "@agent/core"

const STATUS_STYLES: Record<string, { bg: string; text: string; label: string }> = {
  running: { bg: "bg-blue-100", text: "text-blue-700", label: "进行中" },
  completed: { bg: "bg-emerald-100", text: "text-emerald-700", label: "已完成" },
  failed: { bg: "bg-red-100", text: "text-red-700", label: "失败" },
  interrupted: { bg: "bg-amber-100", text: "text-amber-700", label: "已中断" },
  created: { bg: "bg-gray-100", text: "text-gray-600", label: "已创建" },
  waiting_for_input: { bg: "bg-violet-100", text: "text-violet-700", label: "等待输入" },
}

function formatTime(isoStr: string) {
  try {
    const d = new Date(isoStr)
    return d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })
  } catch {
    return ""
  }
}

interface Props {
  session: SessionInfo
  isActive: boolean
  onClick: () => void
}

export function ResultListItem({ session, isActive, onClick }: Props) {
  const cfg = STATUS_STYLES[session.status] ?? STATUS_STYLES.created
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "flex w-full items-center gap-2 rounded-lg px-3 py-2.5 text-left transition-colors",
        isActive
          ? "bg-[hsl(var(--primary)/0.08)] border border-[hsl(var(--primary)/0.3)]"
          : "hover:bg-[hsl(var(--accent))] border border-transparent",
      )}
    >
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="truncate text-sm font-medium text-[hsl(var(--foreground))]">
            {session.intent || "新会话"}
          </span>
          <span
            className={cn(
              "shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium",
              cfg.bg,
              cfg.text,
            )}
          >
            {cfg.label}
          </span>
        </div>
        <div className="mt-0.5 flex items-center gap-2 text-[11px] text-[hsl(var(--muted-foreground))]">
          <span>{formatTime(session.created_at)}</span>
          <span className="rounded bg-[hsl(var(--muted))] px-1.5 py-0.5 text-[10px]">
            自动生成
          </span>
        </div>
      </div>
    </button>
  )
}
