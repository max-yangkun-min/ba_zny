import type {
  ScheduledTask,
  ScheduledTaskSummary,
  ScheduledTaskCalendarItem,
  ScheduledTaskRun,
} from "../schemas/scheduled-task"
import { apiFetch } from "./client"

export interface ScheduledTaskCreatePayload {
  title: string
  description?: string
  script?: string
  prompt: string
  cron: string
  timezone?: string
  workdir?: string
  source_session_id: string
}

export type ScheduledTaskUpdatePayload = Partial<Omit<ScheduledTaskCreatePayload, "source_session_id">> & { enabled?: boolean }

function taskPath(id: string): string {
  return `/api/scheduled-tasks/${encodeURIComponent(id)}`
}

export async function listScheduledTasks(): Promise<ScheduledTaskSummary[]> {
  return apiFetch<ScheduledTaskSummary[]>("/api/scheduled-tasks")
}

export async function createScheduledTask(
  payload: ScheduledTaskCreatePayload,
): Promise<ScheduledTask> {
  return apiFetch<ScheduledTask>("/api/scheduled-tasks", {
    method: "POST",
    body: JSON.stringify(payload),
  })
}

export async function getScheduledTask(id: string): Promise<ScheduledTask> {
  return apiFetch<ScheduledTask>(taskPath(id))
}

export async function updateScheduledTask(
  id: string,
  payload: ScheduledTaskUpdatePayload,
): Promise<ScheduledTask> {
  return apiFetch<ScheduledTask>(taskPath(id), {
    method: "PATCH",
    body: JSON.stringify(payload),
  })
}

export async function deleteScheduledTask(id: string): Promise<void> {
  await apiFetch(taskPath(id), { method: "DELETE" })
}

export async function startScheduledTask(id: string): Promise<ScheduledTask> {
  return apiFetch<ScheduledTask>(`${taskPath(id)}/start`, { method: "POST" })
}

export async function stopScheduledTask(id: string): Promise<ScheduledTask> {
  return apiFetch<ScheduledTask>(`${taskPath(id)}/stop`, { method: "POST" })
}

export async function listScheduledTaskRuns(id: string, offset = 0, runId?: string): Promise<ScheduledTaskRun[]> {
  const params = new URLSearchParams({ offset: String(offset) })
  if (runId) params.set("run_id", runId)
  return apiFetch<ScheduledTaskRun[]>(`${taskPath(id)}/runs?${params}`)
}

export async function getScheduledTaskCalendar(params: {
  from: string
  to: string
}): Promise<ScheduledTaskCalendarItem[]> {
  const search = new URLSearchParams({ from: params.from, to: params.to })
  return apiFetch<ScheduledTaskCalendarItem[]>(
    `/api/scheduled-tasks/calendar?${search.toString()}`,
  )
}

export async function renewScheduledTask(id: string): Promise<ScheduledTask> {
  return apiFetch<ScheduledTask>(`${taskPath(id)}/renew`, { method: "POST" })
}
