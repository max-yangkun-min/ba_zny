import { AlertTriangle, LoaderCircle } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { cn } from "../../lib/utils"
import { useConnectionStore } from "../../stores/connection-store"

const CONNECTION_NOTICE_DELAY_MS = 3_000
const CONNECTION_ERROR_DELAY_MS = 15_000

type ConnectionNoticePhase = "hidden" | "recovering" | "failed"

/**
 * 短暂断线先静默，避免手机 App 从后台恢复时闪出错误。
 * 与 agent-react 的同名组件保持同样的时序；改动任一侧时必须同步另一侧。
 */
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

function getBannerCopy(phase: Exclude<ConnectionNoticePhase, "hidden">, hasEverConnected: boolean) {
  if (phase === "recovering") {
    return {
      icon: <LoaderCircle size={14} className="animate-spin" />,
      toneClass:
        "border-[hsl(var(--swf-warning)/0.25)] bg-[hsl(var(--swf-warning-soft))] text-[hsl(var(--swf-warning))]",
      title: hasEverConnected ? "正在恢复连接…" : "正在连接…",
      detail: "恢复后会自动同步最新消息，请稍候",
    }
  }

  return {
    icon: <AlertTriangle size={14} />,
    toneClass:
      "border-[hsl(var(--swf-danger)/0.25)] bg-[hsl(var(--swf-danger-soft))] text-[hsl(var(--swf-danger))]",
    title: hasEverConnected ? "暂时无法恢复连接" : "暂时无法连接",
    detail: "请检查网络或服务状态，系统会继续自动重试",
  }
}

export function ConnectionBanner() {
  const status = useConnectionStore((state) => state.status)
  const hasEverConnected = useConnectionStore((state) => state.hasEverConnected)
  const connected = status === "connected"
  const phase = useConnectionNoticePhase(connected)

  if (connected || phase === "hidden") return null

  const copy = getBannerCopy(phase, hasEverConnected)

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
