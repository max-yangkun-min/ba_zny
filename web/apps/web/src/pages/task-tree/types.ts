
import type { BoardTaskStatus } from "@blade-hq/agent-client/internal"
import { PROGRESS_STATUS_LABEL } from "@/components/agent-board/board/board-model"

export const API = "/api/agent-board"

export type TaskStatus = BoardTaskStatus

export interface TreeTask {
  id: number
  title: string
  description: string
  status: TaskStatus
  assignee_type: "user" | "agent"
  assignee_name: string
  assignee_display_name?: string | null
  assignee_user_id: string | null
  session_id: string | null
  origin_session_id: string | null
  origin_owner_user_id: string | null
}

export interface TreeSession {
  session_id: string
  label: string
  session_type: string
  solution_id?: string
  is_headless?: boolean
  board_task_id?: number | null
  owner_user_id?: string | null
  owner_username?: string | null
  owner_display_name?: string | null
}

export interface ProjectMeta {
  id: number
  name: string
}

export interface TaskStartInput {
  taskId: number
  title: string
  description: string
}

export const STATUS_LABEL: Record<TaskStatus, string> = PROGRESS_STATUS_LABEL

export const STATUS_CLASS: Record<TaskStatus, string> = {
  todo: "bg-muted text-foreground",
  running: "bg-muted text-foreground",
  ended: "bg-[hsl(var(--swf-success-soft))] text-[hsl(var(--swf-success))]",
  archive: "bg-muted text-muted-foreground",
}

export const DIM = {
  root: { w: 150, h: 88 },
  session: { w: 220, h: 66 },
  task: { w: 240, h: 88 },
}
