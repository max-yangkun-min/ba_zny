import type { RuntimeModelDetails } from "@/agent"

// 模型请求参数的表单状态与序列化。原来同文件的 ModelRequestParamsCard 组件早已没有调用方，已删除。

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
  // 默认不显式发送 tool_choice：部分服务思考模式下会拒绝该参数，
  // 由探测建议或管理员显式开启。
  sendToolChoice: false,
  toolChoice: "omit",
  extraBody: "",
}

export function requestParamsFromModel(model: RuntimeModelDetails): RequestParamsFormState {
  return {
    dialect: model.dialect,
    // 空串是“跟随服务默认”，与显式的 off（关闭思考）不同，往返必须保真。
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
