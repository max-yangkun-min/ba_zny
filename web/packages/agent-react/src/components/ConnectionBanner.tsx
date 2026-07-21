import type { ConnectionStatus } from "@blade-hq/agent-client"
import { AlertTriangle, LoaderCircle } from "lucide-react"
import { cn } from "../lib/utils"

interface Props {
  connection: ConnectionStatus
  className?: string
}

/** 连接状态提示条：数据来自 SessionState.connection，正常连接时不渲染。 */
export function ConnectionBanner({ connection, className }: Props) {
  if (connection === "connected" || connection === "connecting") {
    return null
  }

  const reconnecting = connection === "reconnecting"

  return (
    <div className={cn("blade-chat-banner bg-[hsl(var(--background))] px-5 pt-3", className)}>
      <div
        className={cn(
          "mx-auto flex max-w-3xl items-start gap-3 rounded-2xl border px-4 py-3",
          reconnecting
            ? "border-amber-500/25 bg-amber-500/10 text-amber-100"
            : "border-rose-500/25 bg-rose-500/10 text-rose-100",
        )}
      >
        <span className="mt-0.5 shrink-0">
          {reconnecting ? (
            <LoaderCircle size={14} className="animate-spin" />
          ) : (
            <AlertTriangle size={14} />
          )}
        </span>
        <div className="min-w-0">
          <div className="text-sm font-medium">
            {reconnecting ? "连接已断开，正在重连…" : "连接已断开"}
          </div>
          <div className="text-xs opacity-80">消息同步可能会延迟，系统会继续自动重试</div>
        </div>
      </div>
    </div>
  )
}
