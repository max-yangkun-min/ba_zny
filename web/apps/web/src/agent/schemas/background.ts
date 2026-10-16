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
