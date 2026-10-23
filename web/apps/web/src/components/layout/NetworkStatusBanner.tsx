import { Wifi, WifiOff } from "lucide-react"
import { useEffect, useState } from "react"

type NetworkState = "online" | "offline" | "weak"

type NetworkInformation = {
  effectiveType?: string
  addEventListener?: (type: "change", listener: () => void) => void
  removeEventListener?: (type: "change", listener: () => void) => void
}

const WEAK_CONNECTION_TYPES = new Set(["slow-2g", "2g"])

function getConnection(): NetworkInformation | undefined {
  if (typeof navigator === "undefined") return undefined
  return (navigator as Navigator & { connection?: NetworkInformation }).connection
}

function readNetworkState(): NetworkState {
  if (typeof navigator === "undefined" || !navigator.onLine) return "offline"
  const effectiveType = getConnection()?.effectiveType
  return effectiveType && WEAK_CONNECTION_TYPES.has(effectiveType) ? "weak" : "online"
}

function getStatusCopy(state: NetworkState): { title: string; detail: string } {
  if (state === "offline") {
    return { title: "当前没有网络连接", detail: "恢复网络后可以继续收发消息" }
  }
  if (state === "weak") {
    return { title: "当前网络较弱", detail: "消息发送和加载可能需要更长时间" }
  }
  return { title: "网络已恢复", detail: "可以继续使用对话" }
}

function getStatusClass(state: NetworkState): string {
  if (state === "offline") return "bg-destructive text-destructive-foreground"
  if (state === "weak") return "bg-amber-500 text-white"
  return "bg-emerald-600 text-white"
}

/**
 * 给手机端一个持续可见的网络状态反馈。
 *
 * 消息发送仍由现有聊天链路负责；这个组件只告诉用户为什么请求暂时没有继续，
 * 不会拦截或重放消息，避免在流式会话里制造重复发送。
 */
export function NetworkStatusBanner() {
  const [state, setState] = useState<NetworkState>(readNetworkState)
  const [showRecovered, setShowRecovered] = useState(false)

  useEffect(() => {
    let previous = readNetworkState()
    let recoveredTimer: number | undefined
    const update = () => {
      const next = readNetworkState()
      if (next === "online" && previous !== "online") {
        setShowRecovered(true)
        if (recoveredTimer !== undefined) window.clearTimeout(recoveredTimer)
        recoveredTimer = window.setTimeout(() => setShowRecovered(false), 2500)
      } else if (next !== "online") {
        setShowRecovered(false)
      }
      previous = next
      setState(next)
    }

    window.addEventListener("online", update)
    window.addEventListener("offline", update)
    const connection = getConnection()
    connection?.addEventListener?.("change", update)

    return () => {
      window.removeEventListener("online", update)
      window.removeEventListener("offline", update)
      connection?.removeEventListener?.("change", update)
      if (recoveredTimer !== undefined) window.clearTimeout(recoveredTimer)
    }
  }, [])

  if (state === "online" && !showRecovered) return null

  const isOffline = state === "offline"
  const { title, detail } = getStatusCopy(state)

  return (
    // biome-ignore lint/a11y/useSemanticElements: 顶部固定横幅需要 fixed 定位与 flex 布局，用 div + role="status" 保持样式与 aria 语义一致
    <div
      role="status"
      aria-live="polite"
      className="fixed inset-x-0 top-0 z-[90] flex items-center justify-center px-4"
      style={{ paddingTop: "env(safe-area-inset-top)" }}
    >
      <div
        className={`mt-2 flex w-full max-w-lg items-center gap-2 rounded-lg px-3 py-2 text-xs shadow-md ${getStatusClass(state)}`}
      >
        {isOffline ? <WifiOff size={15} aria-hidden="true" /> : <Wifi size={15} aria-hidden="true" />}
        <span className="min-w-0 flex-1">
          <strong className="font-medium">{title}</strong>
          <span className="ml-1 opacity-90">{detail}</span>
        </span>
        {isOffline ? (
          <button
            type="button"
            className="shrink-0 rounded border border-white/50 px-2 py-1 font-medium hover:bg-white/10"
            onClick={() => window.location.reload()}
          >
            重试
          </button>
        ) : null}
      </div>
    </div>
  )
}
