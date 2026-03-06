import { type } from "arktype"

export const ToolCallInfo = type({
  id: "string",
  name: "string",
  arguments: "string",
  "result?": "string | null",
  "status?": "'pending' | 'done' | 'error'",
})
export type ToolCallInfo = typeof ToolCallInfo.infer

export const ChatMessage = type({
  role: "'user' | 'assistant' | 'tool' | 'error'",
  content: "string",
  "reasoning?": "string",
  "tool_calls?": ToolCallInfo.array(),
  "timestamp?": "string",
})
export type ChatMessage = typeof ChatMessage.infer
