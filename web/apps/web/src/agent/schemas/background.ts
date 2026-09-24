// 类型与 agent-client 的 schemas/background 同源（#2726），只做转出。
// 下面的两个 helper 是 Web 专属：agent-client 没有等价的终态判定。
import type { BackgroundTask } from "@blade-hq/agent-client/internal"

export type { BackgroundTask, BackgroundTaskStopResult } from "@blade-hq/agent-client/internal"

export const TERMINAL_BACKGROUND_STATUSES = [
  "succeeded",
  "failed",
  "cancelled",
  "lost",
] as const satisfies readonly BackgroundTask["status"][]

export function isTerminalBackgroundStatus(status: BackgroundTask["status"]): boolean {
  return (TERMINAL_BACKGROUND_STATUSES as readonly string[]).includes(status)
}
