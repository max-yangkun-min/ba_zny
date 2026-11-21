
export interface AgentBoardProject {
  id: number
  user_id?: string
  name: string
  description: string
  workspace_path: string
  status: "running" | "pending" | "stopped"
  created_at: string
  updated_at: string
  is_favorite?: boolean
  owner_session_id?: string | null
  owner_display_name?: string | null
  owner_username?: string | null
}

export interface AgentBoardSession {
  id: number
  project_id: number
  session_id: string
  session_type: string
  label: string
  solution_id: string
  biz_role_id: string
  created_at: string
  is_headless?: boolean
  board_task_id?: number | null
  board_task_origin_session_id?: string | null
  owner_user_id?: string | null
  owner_username?: string | null
  owner_display_name?: string | null
  workspace_path?: string | null
}

export interface FactoryDraftSession {
  session_id: string
  session_type: string
  label: string
  solution_id?: string
  biz_role_id: string
  created_at: string
}

export type { BoardTaskStatus, ProjectTaskSummary } from "@blade-hq/agent-client/internal"
import type { BoardTaskStatus } from "@blade-hq/agent-client/internal"
export type BoardAssigneeType = "user" | "agent"

export interface BoardTaskTextOutput {
  type: "text"
  content: string
}

export interface BoardTask {
  id: number
  project_id: number
  title: string
  description: string
  status: BoardTaskStatus
  assignee_type: BoardAssigneeType
  assignee_name: string
  assignee_display_name?: string | null
  assignee_user_id: string | null
  origin_session_id: string | null
  origin_owner_user_id?: string | null
  agent_config_id: number | null
  session_id: string | null
  solution_id: string | null
  biz_role_id: string | null
  session_status?: string
  session_intent?: string
  runtime_description?: string
  runtime_state?: "running" | "success" | "error" | "interrupted" | string
  runtime_err_msg?: string
  end_reason?: string
  execution_json?: string
  history_available?: boolean
  history_unavailable_reason?: string
  workspace_cleanup_url?: string
  outputs?: BoardTaskTextOutput[]
  created_at: string
  updated_at: string
}

export interface BoardTaskChangedEvent {
  project_id?: number
  action?: "created" | "updated" | "deleted"
  task?: BoardTask
}

export interface BoardTaskEvent {
  id: number
  project_id: number
  task_id: number
  session_id: string
  source_id: string
  kind: string
  description: string
  err_msg: string
  actor: "agent" | "user" | string
  created_at: string
}

export interface CreateBoardTaskPayload {
  title: string
  description: string
  assignee_type: BoardAssigneeType
  assignee_name: string
  assignee_user_id?: string | null
  origin_session_id?: string | null
  agent_config_id?: number | null
}

export interface AgentConfig {
  id: number
  project_id: number
  agent_key: string
  alias: string
  solution_id: string
  biz_role_id: string
  sort_order: number
  created_at: string
  updated_at: string
}

export interface ProjectMember {
  user_id: string
  role: "owner" | "member"
  username: string
  display_name?: string | null
  avatar_url: string | null
  added_at: string
}

export interface AssignableUser {
  id: string
  username: string
  display_name?: string | null
  avatar_url: string | null
}

export interface GitWorkingChange {
  path: string
  index_status: string
  worktree_status: string
  status: "modified" | "staged" | "untracked"
  additions: number | null
  deletions: number | null
  binary: boolean
}

export interface GitStatus {
  is_git: boolean
  has_project_repo: boolean
  project_repo: string
  branch: string
  remote_url: string
  changes: GitWorkingChange[]
  total_count?: number
  truncated?: boolean
}

export interface GitLogCommit {
  sha: string
  parents: string[]
  author: string
  date: number
  refs: string[]
  subject: string
}

export interface GitLogPage {
  commits: GitLogCommit[]
  next_cursor: number | null
  head: string | null
}

export interface GitCommitDetail {
  sha: string
  parents: string[]
  author: string
  date: number
  subject: string
  body: string
  files: { path: string; additions: number; deletions: number; binary: boolean }[]
  truncated_files: number
}

export interface GitFileDiff {
  type: "new" | "diff" | "binary"
  content: string
  truncated?: boolean
}

export interface GitBranches {
  local: string[]
  remote: string[]
}
