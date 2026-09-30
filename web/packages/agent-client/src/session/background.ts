import type { AgentSessionEvents } from "./events"

const BACKGROUND_STATUSES = [
  "starting",
  "running",
  "cancelling",
  "succeeded",
  "failed",
  "cancelled",
  "lost",
] as const

type BackgroundStatus = (typeof BACKGROUND_STATUSES)[number]

/** Keep an unknown status honest instead of guessing success. */
function normalizeBackgroundStatus(value: unknown): BackgroundStatus {
  return (BACKGROUND_STATUSES as readonly string[]).includes(value as string)
    ? (value as BackgroundStatus)
    : "running"
}

export type BackgroundTaskEvent = {
  id?: string
  task_id?: string
  command?: string
  description?: string
  status?: string
  failure_reason?: string | null
  exit_code?: number | null
  elapsed_seconds?: number
  output_lines_count?: number
  output_preview?: string[]
}

export function completedBackgroundTask(task: BackgroundTaskEvent): AgentSessionEvents["backgroundTask"] | null {
  const taskId = typeof task.id === "string" ? task.id : typeof task.task_id === "string" ? task.task_id : ""
  if (!taskId) return null
  return {
    id: taskId,
    command: typeof task.command === "string" ? task.command : "",
    description: typeof task.description === "string" ? task.description : undefined,
    status: normalizeBackgroundStatus(task.status),
    failureReason: typeof task.failure_reason === "string" ? task.failure_reason : undefined,
    exitCode: typeof task.exit_code === "number" || task.exit_code === null ? task.exit_code : undefined,
    elapsedSeconds: typeof task.elapsed_seconds === "number" ? task.elapsed_seconds : 0,
    output: Array.isArray(task.output_preview) && task.output_preview.length > 0 ? task.output_preview.join("\n") : undefined,
  }
}
