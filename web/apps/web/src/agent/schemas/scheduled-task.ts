import { type } from "arktype"

export const ScheduledTask = type({
  id: "string",
  title: "string",
  prompt: "string",
  cron: "string",
  timezone: "string",
  enabled: "boolean",
  expires_at: "string | null",
  script: "string | null",
  description: "string",
  workdir: "string",
  deleted: "boolean",
  state: "string",
  last_run_status: "string | null",
  next_run_at: "string | null",
  last_run_at: "string | null",
  created_at: "string",
  updated_at: "string",
})
export type ScheduledTask = typeof ScheduledTask.infer
export type ScheduledTaskSummary = Omit<ScheduledTask, "script" | "prompt" | "description" | "workdir">

export const ScheduledTaskRun = type({
  id: "string",
  task_id: "string",
  session_id: "string | null",
  status: "string",
  error: "string | null",
  triggered_at: "string",
  finished_at: "string | null",
  script_output: "string | null",
  exit_code: "number | null",
  script_error: "string | null",
  awakened: "boolean",
})
export type ScheduledTaskRun = typeof ScheduledTaskRun.infer

export const ScheduledTaskCalendarItem = type({
  task_id: "string",
  title: "string",
  occurrences: "string[]",
})
export type ScheduledTaskCalendarItem = typeof ScheduledTaskCalendarItem.infer
