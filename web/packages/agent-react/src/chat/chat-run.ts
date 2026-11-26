import type { ChatMessage, RunTiming } from "@blade-hq/agent-client/internal"

export function lastChatRun(messages: ChatMessage[]) {
  for (let index = messages.length - 1; index >= 0; index--) {
    const run = messages[index].chat_run
    if (run) return run
  }
}

export function formatExecutionDuration(durationMs: number) {
  const totalSeconds = Math.max(0, Math.round(durationMs / 1000))
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return minutes > 0 ? `${minutes}分${seconds}秒` : `${seconds}秒`
}

export function terminalChatLabel(run: RunTiming | undefined) {
  if (!run || (run.status !== "cancelled" && run.status !== "failed")) return null
  const label = run.status === "failed" ? "执行失败" : "执行已中断"
  return run.duration_ms == null ? label : `${label} ${formatExecutionDuration(run.duration_ms)}`
}
