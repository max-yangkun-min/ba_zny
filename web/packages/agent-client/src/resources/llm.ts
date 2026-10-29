import type { BladeClient } from "../blade-client"

export interface ChatCompletionRequest {
  model: string
  messages: { role: string; content?: unknown; [key: string]: unknown }[]
  tools?: { type: "function"; function: { name: string; description?: string; parameters: Record<string, unknown> } }[]
  tool_choice?: "auto" | "none" | "required" | { type: "function"; function: { name: string } }
  stream?: false
  [key: string]: unknown
}
export interface ChatCompletion {
  id: string
  object: "chat.completion"
  created: number
  model: string
  choices: { index: number; finish_reason: string; message: { role: "assistant"; content: string | null; tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[] } }[]
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number }
}

/** One model call. Returned tool calls are data; BA does not execute them. */
export class LlmResource {
  constructor(private client: BladeClient) {}
  readonly chat = { completions: { create: (body: ChatCompletionRequest, options: { signal?: AbortSignal } = {}): Promise<ChatCompletion> =>
    this.client.jsonFromInit("/api/llm/chat/completions", { method: "POST", body: JSON.stringify(body), signal: options.signal }) } }
}
