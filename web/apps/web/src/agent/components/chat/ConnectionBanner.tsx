import { AlertTriangle, LoaderCircle } from "lucide-react"
import { cn } from "../../lib/utils"
import { useConnectionStore } from "../../stores/connection-store"

function getBannerCopy(
  status: "connecting" | "connected" | "disconnected",
  reconnectAttempt: number,
  hasEverConnected: boolean,
) {
  if (status === "connecting") {
    return {
      icon: <LoaderCircle size={14} className="animate-spin" />,
      toneClass:
        "border-[hsl(var(--swf-warning)/0.25)] bg-[hsl(var(--swf-warning-soft))] text-[hsl(var(--swf-warning))]",
      title: "连接已断开，正在重连…",
      detail:
        reconnectAttempt > 0
          ? `正在尝试恢复实时连接（第 ${reconnectAttempt} 次）`
          : "正在尝试恢复实时连接，请稍候",
    }
  }

  return {
    icon: <AlertTriangle size={14} />,
    toneClass: "border-[hsl(var(--swf-danger)/0.25)] bg-[hsl(var(--swf-danger-soft))] text-[hsl(var(--swf-danger))]",
    title: hasEverConnected ? "连接已断开，正在等待重连…" : "暂时无法建立连接",
    detail: hasEverConnected
      ? "消息同步可能会延迟，系统会继续自动重试"
      : "请检查服务是否可用，系统会继续自动重试",
  }
}

export function ConnectionBanner() {
  const status = useConnectionStore((state) => state.status)
  const reconnectAttempt = useConnectionStore((state) => state.reconnectAttempt)
  const hasEverConnected = useConnectionStore((state) => state.hasEverConnected)
  const lastDisconnectedAt = useConnectionStore((state) => state.lastDisconnectedAt)

  if (
    status === "connected" ||
    (!hasEverConnected && lastDisconnectedAt == null)
  ) {
    return null
  }

  const copy = getBannerCopy(status, reconnectAttempt, hasEverConnected)

  return (
    <div className="bg-[hsl(var(--background))] px-5 pt-3">
      <div
        className={cn(
          "mx-auto flex max-w-3xl items-start gap-3 rounded-2xl border px-4 py-3",
          copy.toneClass,
        )}
      >
        <span className="mt-0.5 shrink-0">{copy.icon}</span>
        <div className="min-w-0">
          <div className="text-sm font-medium">{copy.title}</div>
          <div className="text-xs opacity-80">{copy.detail}</div>
        </div>
      </div>
    </div>
  )
}
