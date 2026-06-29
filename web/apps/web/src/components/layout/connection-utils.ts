export function getConnectionMeta(
  status: "connecting" | "connected" | "disconnected",
  reconnectAttempt: number,
  hasEverConnected: boolean,
) {
  if (status === "connected") {
    return {
      dotClass: "bg-emerald-400",
      label: "已连接",
      pillClass:
        "border-emerald-500/25 bg-emerald-500/10 text-emerald-300",
    }
  }

  if (status === "connecting") {
    return {
      dotClass: "bg-amber-400 animate-pulse",
      label:
        reconnectAttempt > 0 ? `重连中 ${reconnectAttempt}` : "连接中",
      pillClass:
        "border-amber-500/25 bg-amber-500/10 text-amber-300",
    }
  }

  return {
    dotClass: "bg-rose-400",
    label: hasEverConnected ? "已断开" : "未连接",
    pillClass: "border-rose-500/25 bg-rose-500/10 text-rose-300",
  }
}
