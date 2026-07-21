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

export type ModelAuthMode = "current_user" | "fixed_key" | "none"

export interface RuntimeModelService {
  name: string
  base_url: string
  api_key_configured: boolean
  thinking_request_format: ThinkingRequestFormat
  effective_thinking_request_format: Exclude<ThinkingRequestFormat, "auto">
  auth_mode: ModelAuthMode
}

export interface RuntimeModelDetails {
  id: string
  label: string
  context_window: number
  supports_vision: boolean
}

export interface RuntimeModelConfig {
  id: string
  model: RuntimeModelDetails
  source: "gateway" | "admin"
  overridden: boolean
}

export interface RuntimeModelConfigCollection {
  service: RuntimeModelService
  items: RuntimeModelConfig[]
  default_model_id: string
  default_source: "admin" | "startup" | "gateway" | "none"
  admin_default_model_id: string | null
  admin_default_available: boolean
  source: "saved" | "startup"
  catalog_incomplete: boolean
  catalog_stale: boolean
}

export interface UpdateRuntimeModelService {
  base_url: string
  api_key?: string
  thinking_request_format: ThinkingRequestFormat
  auth_mode: ModelAuthMode
}

export interface UpdateModelDetails {
  id: string
  context_window: number | null
  supports_vision: boolean
}

export interface UpdateRuntimeModelConfig {
  model: UpdateModelDetails
}

export interface ModelConfigProbe {
  model_id: string
}

export interface ModelCandidatesRequest {
  service: UpdateRuntimeModelService
}

export interface ModelCandidatesResult {
  service_name: string
  models: string[]
}

export interface ContextWindowDetectionResult {
  service_name: string
  model_id: string
  context_window: number
}

export interface ModelConfigTestResult {
  ok: boolean
  service_name: string
  model_id: string
}

export function getRuntimeModelConfigs(): Promise<RuntimeModelConfigCollection> {
  return apiFetch<RuntimeModelConfigCollection>("/api/admin/model-config")
}

export function updateRuntimeModelService(
  service: UpdateRuntimeModelService,
): Promise<RuntimeModelConfigCollection> {
  return apiFetch<RuntimeModelConfigCollection>("/api/admin/model-config/service", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(service),
  })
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
    `/api/admin/model-config/models/${encodeURIComponent(configId)}`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(config),
    },
  )
}

export function deleteRuntimeModelConfig(configId: string): Promise<RuntimeModelConfigCollection> {
  return apiFetch<RuntimeModelConfigCollection>(
    `/api/admin/model-config/models/${encodeURIComponent(configId)}`,
    { method: "DELETE" },
  )
}

export function setDefaultRuntimeModelConfig(
  configId: string,
): Promise<RuntimeModelConfigCollection> {
  return apiFetch<RuntimeModelConfigCollection>("/api/admin/model-config/default", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model_id: configId }),
  })
}

export function clearDefaultRuntimeModelConfig(): Promise<RuntimeModelConfigCollection> {
  return apiFetch<RuntimeModelConfigCollection>("/api/admin/model-config/default/reset", {
    method: "PUT",
  })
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
