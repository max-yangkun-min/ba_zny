export function getConnectionMeta(
  status: "connecting" | "connected" | "disconnected",
  reconnectAttempt: number,
  hasEverConnected: boolean,
) {
  if (status === "connected") {
    return {
      dotClass: "bg-[hsl(var(--swf-success))]",
      label: "已连接",
      pillClass:
        "border-[hsl(var(--swf-success)/0.3)] bg-[hsl(var(--swf-success-soft))] text-[hsl(var(--swf-success))]",
    }
  }

  if (status === "connecting") {
    return {
      dotClass: "bg-[hsl(var(--swf-warning))] animate-pulse",
      label:
        reconnectAttempt > 0 ? `重连中 ${reconnectAttempt}` : "连接中",
      pillClass:
        "border-[hsl(var(--swf-warning)/0.3)] bg-[hsl(var(--swf-warning-soft))] text-[hsl(var(--swf-warning))]",
    }
  }

  return {
    dotClass: "bg-[hsl(var(--swf-danger))]",
    label: hasEverConnected ? "已断开" : "未连接",
    pillClass: "border-[hsl(var(--swf-danger)/0.3)] bg-[hsl(var(--swf-danger-soft))] text-[hsl(var(--swf-danger))]",
  }
}
