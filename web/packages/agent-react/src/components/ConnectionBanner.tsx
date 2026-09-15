import type { ConnectionStatus } from "@blade-hq/agent-client"
import { AlertTriangle, LoaderCircle } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { cn } from "../lib/utils"

const CONNECTION_NOTICE_DELAY_MS = 3_000
const CONNECTION_ERROR_DELAY_MS = 15_000

type ConnectionNoticePhase = "hidden" | "recovering" | "failed"

interface Props {
  connection: ConnectionStatus
  className?: string
}

/** 与内置 Web 的 ConnectionBanner 保持同样的前台恢复容错时序。 */
function useConnectionNoticePhase(connected: boolean): ConnectionNoticePhase {
  const [phase, setPhase] = useState<ConnectionNoticePhase>("hidden")
  const connectedRef = useRef(connected)
  const timersRef = useRef<ReturnType<typeof setTimeout>[]>([])

  connectedRef.current = connected

  useEffect(() => {
    const clearTimers = () => {
      for (const timer of timersRef.current) clearTimeout(timer)
      timersRef.current = []
    }
    const startGracePeriod = () => {
      clearTimers()
      setPhase("hidden")
      timersRef.current = [
        setTimeout(() => setPhase("recovering"), CONNECTION_NOTICE_DELAY_MS),
        setTimeout(() => setPhase("failed"), CONNECTION_ERROR_DELAY_MS),
      ]
    }

    if (connected) {
      clearTimers()
      setPhase("hidden")
    } else {
      startGracePeriod()
    }

    const handleForeground = () => {
      if (!connectedRef.current) startGracePeriod()
    }
    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") handleForeground()
    }

    window.addEventListener("blade:app-active", handleForeground)
    window.addEventListener("focus", handleForeground)
    window.addEventListener("pageshow", handleForeground)
    document.addEventListener("visibilitychange", handleVisibilityChange)
    return () => {
      clearTimers()
      window.removeEventListener("blade:app-active", handleForeground)
      window.removeEventListener("focus", handleForeground)
      window.removeEventListener("pageshow", handleForeground)
      document.removeEventListener("visibilitychange", handleVisibilityChange)
    }
  }, [connected])

  return phase
}

/** 连接状态提示条：短暂断线静默，超过容错时间后再逐级提示。 */
export function ConnectionBanner({ connection, className }: Props) {
  const hasConnectedRef = useRef(connection === "connected" || connection === "reconnecting")
  if (connection === "connected") hasConnectedRef.current = true
  const connected = connection === "connected"
  const phase = useConnectionNoticePhase(connected)
  if (connected || phase === "hidden") return null

  const recovering = phase === "recovering"
  const firstConnection = !hasConnectedRef.current

  return (
    <div part="banner" className={cn("blade-chat-banner bg-[hsl(var(--background))] px-5 pt-3", className)}>
      <div
        className={cn(
          "mx-auto flex max-w-3xl items-start gap-3 rounded-2xl border px-4 py-3",
          recovering
            ? "border-amber-500/25 bg-amber-500/10 text-amber-100"
            : "border-rose-500/25 bg-rose-500/10 text-rose-100",
        )}
      >
        <span className="mt-0.5 shrink-0">
          {recovering ? (
            <LoaderCircle size={14} className="animate-spin" />
          ) : (
            <AlertTriangle size={14} />
          )}
        </span>
        <div className="min-w-0">
          <div className="text-sm font-medium">
            {recovering
              ? firstConnection
                ? "正在连接…"
                : "正在恢复连接…"
              : "暂时无法连接"}
          </div>
          <div className="text-xs opacity-80">
            {recovering
              ? "恢复后会自动同步最新消息，请稍候"
              : "请检查网络或服务状态，系统会继续自动重试"}
          </div>
        </div>
      </div>
    </div>
  )
}
