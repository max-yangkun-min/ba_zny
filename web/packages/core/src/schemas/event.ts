import { type } from "arktype"

export const ContentDelta = type({ content: "string" })
export type ContentDelta = typeof ContentDelta.infer

export const ToolCallCreated = type({
  index: "number",
  id: "string",
  function: type({ name: "string", arguments: "string" }),
})
export type ToolCallCreated = typeof ToolCallCreated.infer

export const ToolResultDone = type({
  tool_call_id: "string",
  function: type({ name: "string" }),
  content: "string",
})
export type ToolResultDone = typeof ToolResultDone.infer

export const LlmResponseDone = type({
  role: "string",
  "content?": "string | null",
  "reasoning?": "string | null",
  "tool_calls?": type({
    id: "string",
    function: type({ name: "string", arguments: "string" }),
  }).array(),
})
export type LlmResponseDone = typeof LlmResponseDone.infer

export const ChatEnd = type({ status: "string", duration_ms: "number" })
export type ChatEnd = typeof ChatEnd.infer

export const SystemError = type({ message: "string" })
export type SystemError = typeof SystemError.infer

export const SessionStatusEvent = type({ session_id: "string", status: "string" })
export type SessionStatusEvent = typeof SessionStatusEvent.infer
