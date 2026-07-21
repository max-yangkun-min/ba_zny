import { type } from "arktype"

export const ScheduledTask = type({
  id: "string",
  title: "string",
  prompt: "string",
  cron: "string",
  timezone: "string",
  enabled: "boolean",
  expires_at: "string | null",
  skip_confirmations: "boolean",
  model: "string | null",
  next_run_at: "string | null",
  last_run_at: "string | null",
  created_at: "string",
  updated_at: "string",
})
export type ScheduledTask = typeof ScheduledTask.infer

export const ScheduledTaskRun = type({
  id: "string",
  task_id: "string",
  session_id: "string | null",
  status: "string",
  error: "string | null",
  triggered_at: "string",
  finished_at: "string | null",
})
export type ScheduledTaskRun = typeof ScheduledTaskRun.infer

export const ScheduledTaskCalendarItem = type({
  task_id: "string",
  title: "string",
  occurrences: "string[]",
})
export type ScheduledTaskCalendarItem = typeof ScheduledTaskCalendarItem.infer
