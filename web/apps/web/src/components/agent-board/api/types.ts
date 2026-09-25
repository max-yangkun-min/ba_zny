/**
 * 软件工厂（agent-board）接口的数据形状。同一份接口数据在各处只有这一套类型，
 * 页面需要精简形状时自己派生，不要再各写一个同名 interface。
 */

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
  /** 非空表示这是某个对话自己的任务看板：只有主人一个成员，只能派给智能体。 */
  owner_session_id?: string | null
  /** 创建者展示名 / 登录名，项目列表接口下发。 */
  owner_display_name?: string | null
  owner_username?: string | null
}

/** `GET /projects/:id/sessions` 的一行：项目里的一次对话。 */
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

/** `GET /drafts`：还没加入任何项目的软件工厂对话。 */
export interface FactoryDraftSession {
  session_id: string
  session_type: string
  label: string
  solution_id?: string
  biz_role_id: string
  created_at: string
}

export type BoardTaskStatus = "todo" | "running" | "review" | "done" | "archive"
export type BoardAssigneeType = "user" | "agent"

export interface BoardTaskTextOutput {
  type: "text"
  content: string
}

/** `GET /projects/:id/board-tasks` 的一项，缓存里存接口原样返回的数组。 */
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
  outputs?: BoardTaskTextOutput[]
  created_at: string
  updated_at: string
}

/** `GET /board-task-summary` 的一项：一个可见项目在各看板列上的任务数。 */
export interface ProjectTaskSummary {
  project_id: number
  todo: number
  running: number
  review: number
  done: number
  archive: number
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
  /** 未跟踪文件与二进制文件没有行数，显示成「新文件」/「二进制」而不是 +0 -0 */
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
  /** 服务端截断后的变更列表，总数看 total_count */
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
  /** 首页解析出的 HEAD 快照；后续页带上它，避免浏览期间新提交打乱 skip 游标 */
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
