import { apiFetch } from "./client"

export type ThinkingRequestFormat =
  | "auto"
  | "none"
  | "openai_reasoning_effort"
  | "openrouter_reasoning"
  | "deepseek_thinking"
  | "together_reasoning"
  | "zai_thinking"
  | "qwen_enable_thinking"
  | "sglang_chat_template"

export interface RuntimeProviderConfig {
  name: string
  base_url: string
  api_key_configured: boolean
  thinking_request_format: ThinkingRequestFormat
  effective_thinking_request_format: Exclude<ThinkingRequestFormat, "auto">
}

export interface RuntimeModelDetails {
  id: string
  context_window: number
  supports_vision: boolean
}

export interface RuntimeModelConfig {
  id: string
  provider: RuntimeProviderConfig
  model: RuntimeModelDetails
}

export interface RuntimeModelConfigCollection {
  items: RuntimeModelConfig[]
  default_config_id: string
  source: "saved" | "startup"
}

export interface UpdateProviderConfig {
  base_url: string
  api_key?: string
  thinking_request_format: ThinkingRequestFormat
}

export interface UpdateModelDetails {
  id: string
  context_window: number
  supports_vision: boolean
}

export interface UpdateRuntimeModelConfig {
  provider: UpdateProviderConfig
  model: UpdateModelDetails
}

export interface ModelConfigProbe {
  provider: UpdateProviderConfig
  model_id: string
  config_id?: string
}

export interface ModelCandidatesRequest {
  provider: UpdateProviderConfig
  config_id?: string
}

export interface ModelCandidatesResult {
  provider_name: string
  models: string[]
}

export interface ContextWindowDetectionResult {
  provider_name: string
  model_id: string
  context_window: number
}

export interface ModelConfigTestResult {
  ok: boolean
  provider_name: string
  model_id: string
}

export function getRuntimeModelConfigs(): Promise<RuntimeModelConfigCollection> {
  return apiFetch<RuntimeModelConfigCollection>("/api/admin/model-config")
}

export function createRuntimeModelConfig(
  config: UpdateRuntimeModelConfig,
): Promise<RuntimeModelConfigCollection> {
  return apiFetch<RuntimeModelConfigCollection>("/api/admin/model-config", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(config),
  })
}

export function updateRuntimeModelConfig(
  configId: string,
  config: UpdateRuntimeModelConfig,
): Promise<RuntimeModelConfigCollection> {
  return apiFetch<RuntimeModelConfigCollection>(
    `/api/admin/model-config/${encodeURIComponent(configId)}`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(config),
    },
  )
}

export function deleteRuntimeModelConfig(configId: string): Promise<RuntimeModelConfigCollection> {
  return apiFetch<RuntimeModelConfigCollection>(
    `/api/admin/model-config/${encodeURIComponent(configId)}`,
    { method: "DELETE" },
  )
}

export function setDefaultRuntimeModelConfig(
  configId: string,
): Promise<RuntimeModelConfigCollection> {
  return apiFetch<RuntimeModelConfigCollection>(
    `/api/admin/model-config/${encodeURIComponent(configId)}/default`,
    { method: "PUT" },
  )
}

export function detectContextWindow(
  config: ModelConfigProbe,
): Promise<ContextWindowDetectionResult> {
  return apiFetch<ContextWindowDetectionResult>("/api/admin/model-config/detect-context-window", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(config),
  })
}

export function listModelCandidates(
  config: ModelCandidatesRequest,
): Promise<ModelCandidatesResult> {
  return apiFetch<ModelCandidatesResult>("/api/admin/model-config/candidates", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(config),
  })
}

export function testRuntimeModelConfig(config: ModelConfigProbe): Promise<ModelConfigTestResult> {
  return apiFetch<ModelConfigTestResult>("/api/admin/model-config/test", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(config),
  })
}
