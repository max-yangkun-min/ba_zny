import { cn } from "@blade-hq/agent-kit/react"
import type { SessionInfo } from "@blade-hq/agent-kit/react"
import { MessageSquare } from "lucide-react"

const STATUS_STYLES: Record<string, { bg: string; text: string; label: string }> = {
  running: { bg: "bg-blue-100", text: "text-blue-700", label: "进行中" },
  completed: { bg: "bg-emerald-100", text: "text-emerald-700", label: "已完成" },
  failed: { bg: "bg-red-100", text: "text-red-700", label: "失败" },
  interrupted: { bg: "bg-amber-100", text: "text-amber-700", label: "已中断" },
  created: { bg: "bg-gray-100", text: "text-gray-600", label: "已创建" },
  waiting_for_input: { bg: "bg-violet-100", text: "text-violet-700", label: "等待输入" },
}

/**
 * ship-attack v2 PR7：成果表时间格式统一为 "YYYY-MM-DD HH:mm:ss"（R3.3）。
 * 旧的 "HH:mm" 丢失日期信息，同天多 session 或跨天 session 无法辨别。
 */
function formatTime(isoStr: string): string {
  try {
    const d = new Date(isoStr)
    if (Number.isNaN(d.getTime())) return ""
    const pad = (n: number): string => String(n).padStart(2, "0")
    return (
      `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
      `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
    )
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
        "group w-full p-3 border rounded-lg transition-colors text-left",
        isActive ? "bg-accent/20 border-primary" : "hover:bg-accent/10",
      )}
    >
      <div className="flex items-start gap-2">
        <MessageSquare className="w-4 h-4 mt-0.5 flex-shrink-0 text-muted-foreground" />
        <div className="flex-1 min-w-0 space-y-1.5">
          <div className="flex items-center gap-2">
            <div className="text-xs font-medium truncate flex-1">{session.intent || "新会话"}</div>
            <span
              className={cn(
                "shrink-0 rounded-md border px-1.5 py-0.5 text-xs font-semibold h-5 inline-flex items-center",
                cfg.bg,
                cfg.text,
              )}
            >
              {cfg.label}
            </span>
          </div>
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <span>{formatTime(session.created_at)}</span>
          </div>
        </div>
      </div>
    </button>
  )
}
