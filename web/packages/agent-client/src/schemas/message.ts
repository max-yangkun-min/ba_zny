import type { ToolEvidence, ContentBlock, PendingQuestionRef, ToolBridgeContent } from "./projection"
import type { ContextProjectionData } from "./context"

export interface TextContentPart {
  type: "text"
  text: string
}

export interface ImageUrlContentPart {
  type: "image_url"
  image_url: {
    url: string
    source_path?: string
    width?: number
    height?: number
  }
}

export interface FileContentPart {
  type: "file"
  name: string
  data: string
}

export type MessageContentPart = TextContentPart | ImageUrlContentPart | FileContentPart
export type MessageContent = string | MessageContentPart[]

/** 固定流程解释执行落史的一步(workflow:run 专用):刷新后时间线从这里重建。 */
export interface WorkflowStepInfo {
  step_id: string
  desc?: string
  step_kind?: string // agent | step | parallel | choice | end
  status?: string // done | error | cancelled
  output?: string
  /** 直播时的先后:步骤宣告与它的输出/失败行(条目按终态落盘,重建按这两个值排回去) */
  seq?: number
  log_seq?: number
}

export interface ToolCallInfo {
  evidence?: ToolEvidence[]
  id: string
  name: string
  display_name?: string | null
  arguments: string
  result?: unknown
  status?: "pending" | "done" | "error" | "cancelled" | "awaiting_answer"
  duration_ms?: number | null
  pending_question_ref?: PendingQuestionRef | null
  workflow_steps?: WorkflowStepInfo[] | null
}

export type { ToolBridgeContent }

/** Derive tool status from the result content string. */
export function inferToolStatus(
  resultStr: string,
): "done" | "error" | "cancelled" {
  if (resultStr.includes('"Cancelled by user"')) return "cancelled"
  try {
    const parsed = JSON.parse(resultStr)
    if (typeof parsed === "object" && parsed !== null) {
      // Direct error: {"error": "..."}
      if ("error" in parsed && parsed.error) return "error"
      // 部分工具把输出包装为 {"result": {"error": "..."}, ...}
      const nested = parsed.result
      if (typeof nested === "object" && nested !== null && "error" in nested && nested.error) {
        return "error"
      }
    }
  } catch {
    // not JSON, treat as success
  }
  return "done"
}

export interface MemoryRefInfo {
  id: number
  content_preview: string
  skill_name?: string | null
}

export interface CompactionInfo {
  compaction_id: string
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

export interface ChatMessage {
  role: "user" | "assistant" | "tool" | "error"
  content: MessageContent
  reasoning?: string
  tool_calls?: ToolCallInfo[]
  status?: "streaming" | "completed" | "paused" | "failed" | "interrupted"
  duration_ms?: number
  timestamp?: string
  entry_id?: string
  client_request_id?: string
  /** Stable React key retained when an optimistic user message is confirmed. */
  render_id?: string
  parent_id?: string | null
  loop_name?: string
  /** Entry kind from backend -- present for non-message entries like mode changes. */
  kind?: string
  /** Memory references injected into this turn's context */
  refs?: import("./plugin-refs").MessageRef[]
  context_attachments?: import("./context-attachments").ContextAttachment[]
  topic_asset_refs?: import("./topic-assets").TopicAssetRef[]
  memory_refs?: MemoryRefInfo[]
  /** Raw projection blocks for block-level UI rendering. */
  blocks?: ContentBlock[]
  /** Compaction metadata for compaction turns. */
  compaction?: CompactionInfo
  /** Sourced Context metadata for rendering or headless consumers. */
  context?: ContextProjectionData
}
