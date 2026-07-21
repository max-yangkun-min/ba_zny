import type {
  ScheduledTask,
  ScheduledTaskCalendarItem,
  ScheduledTaskRun,
} from "../schemas/scheduled-task"
import { apiFetch } from "./client"

export interface ScheduledTaskCreatePayload {
  title: string
  prompt: string
  cron: string
  timezone?: string
  enabled?: boolean
  expires_at?: string | null
  skip_confirmations?: boolean
  model?: string | null
}

export type ScheduledTaskUpdatePayload = Partial<ScheduledTaskCreatePayload>

function taskPath(id: string): string {
  return `/api/scheduled-tasks/${encodeURIComponent(id)}`
}

export async function listScheduledTasks(): Promise<ScheduledTask[]> {
  return apiFetch<ScheduledTask[]>("/api/scheduled-tasks")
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

export async function listScheduledTaskRuns(id: string): Promise<ScheduledTaskRun[]> {
  return apiFetch<ScheduledTaskRun[]>(`${taskPath(id)}/runs`)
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
