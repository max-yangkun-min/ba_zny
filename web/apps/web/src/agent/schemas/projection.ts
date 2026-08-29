export interface ToolBridgeContent {
  action: string
  payload?: unknown
}

export interface ContentBlock {
  type:
    | "text"
    | "thinking"
    | "tool_use"
    | "tool_result"
    | "tool_ui"
    | "tool_bridge"
    | "system_notification"
    | "mode_change"
    | "plan_status"
    | "ask_user_answer"
  content: unknown
  tool_call_id?: string | null
  tool_name?: string | null
  display_name?: string | null
  /** tool_bridge 的跨历史/实时 canonical 投递身份。 */
  delivery_id?: string | null
}

export interface PendingQuestionRef {
  child_loop_name: string
  child_tool_call_id: string
  description?: string | null
}

export interface ToolCallProjection {
  id: string
  tool_name: string
  display_name: string
  arguments: string
  status: "pending" | "done" | "error" | "cancelled" | "awaiting_answer" | string
  result?: unknown
  duration_ms?: number | null
  ran_in_parallel?: boolean
  pending_question_ref?: PendingQuestionRef | null
}

export interface MemoryRef {
  id: number
  content_preview: string
  skill_name?: string | null
}

/** 本轮交付给用户的成果：工作区里的文件，或可以打开的网址。 */
export interface FinalArtifact {
  kind: "file" | "link"
  /** file 是文件路径（相对工作目录或容器内绝对路径）；link 是 http/https 网址。 */
  target: string
  label: string
}

export interface PostChatFollowup {
  assistant_entry_id: string
  recaption?: string
  suggestions: string[]
  final_artifacts?: FinalArtifact[]
  feedback_eligible: boolean
  feedback_scope: "latest_result"
}

export interface TurnProjection {
  id: string
  sequence: number
  turn_id: string
  loop_id: string
  kind?: "message" | "context" | "compaction"
  role: "user" | "assistant" | "system"
  status: "streaming" | "completed" | "paused" | "failed" | "interrupted"
  blocks: ContentBlock[]
  tool_calls: ToolCallProjection[]
  model?: string | null
  usage?: Record<string, unknown> | null
  duration_ms?: number
  first_token_ms?: number | null
  stream_duration_ms?: number | null
  first_token_delivery_ms?: number | null
  started_at?: string | null
  context_window?: number
  memory_refs?: MemoryRef[] | null
  post_chat_followup?: PostChatFollowup | null
  parent_fork_tool_call_id?: string | null
  context_kind?: string | null
  context_key?: string | null
  context_name?: string | null
  context_order?: number | null
  context_action?: import("@blade-hq/agent-client").ContextAction | null
  context_revision?: string | null
  /** 原始 Context 内容仅供开发者模式诊断；常规消息投影不消费。 */
  context_content?: unknown
  display_title?: string | null
  display_summary?: string | null
  sources?: import("@blade-hq/agent-client").ContextSourceInfo[] | null
  /** Client-only stable identity for reconciling an optimistic user turn. */
  client_render_id?: string | null
  client_request_id?: string | null
  compaction_id?: string | null
  summary_preview?: string | null
  summary_full?: string | null
  archived_count?: number | null
  archived_files?: ArchivedFileInfo[] | null
  archived_tool_calls?: ArchivedToolCallInfo[] | null
  tokens_before?: number | null
  tokens_after?: number | null
  saved_ratio?: number | null
  trigger?: "auto" | "manual" | "forced_retry" | null
  failure_reason?: string | null
  fallback_applied?: boolean | null
}

export interface ArchivedFileInfo {
  tool_name?: string | null
  filename?: string | null
  relative_path?: string | null
  size_bytes?: number | null
}

export interface ArchivedToolCallInfo {
  tool_call_id?: string | null
  tool_name?: string | null
  archive_path?: string | null
  replacement_content?: string | null
  entry_id?: string | null
}

export interface PatchEnvelope {
  sequence: number
  turn_id: string
  loop_id: string
  patch_type: string
  data: {
    turn?: TurnProjection
    workspace_changed?: {
      tool_call_id?: string
      tool_name?: string
      workspace_path?: string
    }
  }
}
