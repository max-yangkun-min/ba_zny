import { type } from "arktype"
import type { Solution } from "./solution"

export const SessionStatus = type(
  "'created' | 'running' | 'completed' | 'failed' | 'interrupted' | 'waiting_for_input'",
)
export type SessionStatus = typeof SessionStatus.infer

export type ModeId = "planning" | "executing"

export type PublishedSolutionRef =
  | { source: "builtin"; name: string }
  | { source: "hub"; org: string; name: string }

/** 回放时录制内容的播放倍速。 */
export type ReplaySpeed = 1 | 2 | 5

/**
 * 新建回放会话时的默认倍速。
 *
 * 所有创建入口都用它——曾经侧栏走 API 默认 5x、设置菜单初始化成 1x，
 * 同一个源对话从不同入口开出来速度不一样。
 */
export const DEFAULT_REPLAY_SPEED: ReplaySpeed = 5

export interface ReplaySettings {
  hide_failed_tools?: boolean
  on_mismatch?: "silent" | "ask"
  show_input_hint?: boolean
  show_next_button?: boolean
}

export type ReplayMode = "sandbox_files_only" | "live_tools"
export type ReplayPreset = "formal" | "technical"
export type ReplayToolAction = { id: string; choice: "retry" | "skip" | "stop" }

export interface ReplayState extends ReplaySettings {
  source_session_id?: string
  status?: "replay" | "autonomous"
  speed?: ReplaySpeed
  next_source_entry_id?: string | null
  ended_at?: string | null
  autonomous_reason?: string | null
  mode?: ReplayMode
  next_input_hint?: string | null
  record_workspace_snapshots?: boolean
  tool_failure?: { id: string; tool: string } | null
}

/** 某个会话能否作为回放来源。 */
export interface ReplayPreview {
  session_id: string
  intent?: string | null
  supported: boolean
  /** supported 为 false 时给出的原因，可直接展示给用户。 */
  reason?: string | null
}

export interface SessionPortMapping {
  container_port: number
  host_port: number
}

/**
 * 列表搜索时单条会话的命中信息。
 * - field='title'：关键词出现在 intent 里，snippet 为 null（标题本身就在 UI 上）
 * - field='content'：关键词出现在历史消息里，snippet 含截窗预览与角色
 */
export interface SessionSearchMatch {
  field: "title" | "content"
  snippet: { role: string; text: string } | null
}

export const SessionInfo = type({
  id: "string",
  intent: "string",
  status: SessionStatus,
  created_at: "string",
  updated_at: "string",
  "shared?": "boolean",
  "anonymous?": "boolean",
  "memory_enabled?": "boolean",
  "is_persistent?": "boolean",
  "initiator?": "'ui' | 'sdk' | 'unknown' | null",
  "is_headless?": "boolean",
  "scheduled_task_id?": "string",
  "parent_session_id?": "string | null",
  "subagent_name?": "string | null",
  "subagent_readonly?": "boolean | null",
  "viewer_role?": "'owner' | 'viewer'",
  "model?": "string | null",
  "enable_thinking?": "boolean | null",
  "solution_id?": "string | null",
  "solution_ref?": "unknown",
  "biz_role_id?": "string | null",
  "solution?": "unknown",
  "plan_summary?": "string | null",
  "replay_state?": "unknown",
  "is_pinned?": "boolean",
  "pinned_at?": "string | null",
  "is_example?": "boolean",
  "ports?": "unknown",
  "disable_tools?": "string[]",
  "workspace_path?": "string | null",
  "ba_version?": "string | null",
  "sandbox_version?": "string | null",
  "pack?": "string",
  "chat_group_id?": "string | null",
  // Which runtime the session runs in. Absent on deployments that predate it,
  // which is the same meaning as "sandbox".
  "runtime_kind?": "'sandbox' | 'lite'",
  "match?": "unknown",
})
export type SessionInfo = Omit<
  typeof SessionInfo.infer,
  "solution" | "ports" | "match"
> & {
  shared?: boolean
  memory_enabled?: boolean
  is_persistent?: boolean
  is_headless?: boolean
  viewer_role?: "owner" | "viewer"
  runtime_kind?: "sandbox" | "lite"
  model?: string | null
  enable_thinking?: boolean | null
  solution_id?: string | null
  solution_ref?: PublishedSolutionRef | null
  biz_role_id?: string | null
  solution?: Solution | null
  replay_state?: ReplayState | null
  is_pinned?: boolean
  pinned_at?: string | null
  is_example?: boolean
  ports?: SessionPortMapping[]
  disable_tools?: string[]
  workspace_path?: string | null
  ba_version?: string | null
  sandbox_version?: string | null
  chat_group_id?: string | null
  /** 仅在带 q 搜索的列表响应中出现；普通列表里此字段缺省。 */
  match?: SessionSearchMatch | null
}

export interface SessionDetail extends SessionInfo {
  active_plan?: import("./plan").PlanDocument | null
  active_branch_tip?: string
  /** Fresh history writer occupancy; absent when the server cannot report it. */
  history_busy?: boolean
  preview_url?: string | null
  /**
   * 会话级环境变量（owner-only）。后端仅在 GET detail 和 PUT /env 响应中返回，
   * 列表/搜索响应不带此字段。调用 setSessionEnv 后可类型安全地读回。
   */
  env?: Record<string, string>
}
