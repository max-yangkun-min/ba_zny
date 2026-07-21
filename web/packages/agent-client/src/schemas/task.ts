import { type } from "arktype"

export const TaskStatus = type("'pending' | 'in_progress' | 'done' | 'failed' | 'skipped'")
export type TaskStatus = typeof TaskStatus.infer

export const Task = type({
  id: "string",
  goal: "string",
  skills: "string[]",
  depends_on: "string[]",
  status: TaskStatus,
  result_summary: "string",
  number: "string",
})
export type Task = typeof Task.infer
