export interface TextContentPart {
  type: "text"
  text: string
}

export interface ImageUrlContentPart {
  type: "image_url"
  image_url: {
    url: string
  }
}

export type MessageContentPart = TextContentPart | ImageUrlContentPart
export type MessageContent = string | MessageContentPart[]

export interface ToolCallInfo {
  id: string
  name: string
  arguments: string
  result?: string | null
  status?: "pending" | "done" | "error" | "cancelled"
}

export interface ChatMessage {
  role: "user" | "assistant" | "tool" | "error"
  content: MessageContent
  reasoning?: string
  tool_calls?: ToolCallInfo[]
  timestamp?: string
  entry_id?: string
  parent_id?: string | null
  loop_name?: string
  /** Entry kind from backend — present for non-message entries like planning_enter/exit */
  kind?: string
}
