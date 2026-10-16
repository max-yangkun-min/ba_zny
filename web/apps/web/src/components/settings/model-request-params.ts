import type { RuntimeModelDetails } from "@/agent"


export interface RequestParamsFormState {
  dialect: string
  reasoningLevel: string
  maxTokens: string
  maxTokensField: string
  temperature: string
  topP: string
  sendToolChoice: boolean
  toolChoice: "omit" | "auto" | "required" | "none"
  extraBody: string
}

export const EMPTY_REQUEST_PARAMS: RequestParamsFormState = {
  dialect: "",
  reasoningLevel: "",
  maxTokens: "",
  maxTokensField: "",
  temperature: "",
  topP: "",
  sendToolChoice: false,
  toolChoice: "omit",
  extraBody: "",
}

export function requestParamsFromModel(model: RuntimeModelDetails): RequestParamsFormState {
  return {
    dialect: model.dialect,
    reasoningLevel: model.reasoning_level || "",
    maxTokens: model.max_tokens == null ? "" : String(model.max_tokens),
    maxTokensField: model.max_tokens_field,
    temperature: model.temperature == null ? "" : String(model.temperature),
    topP: model.top_p == null ? "" : String(model.top_p),
    sendToolChoice: model.send_tool_choice === true,
    toolChoice: model.tool_choice || "omit",
    extraBody: model.extra_body ? JSON.stringify(model.extra_body, null, 2) : "",
  }
}

export function isValidJsonObject(text: string): boolean {
  try {
    const parsed = JSON.parse(text)
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
  } catch {
    return false
  }
}
