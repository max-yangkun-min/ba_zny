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

/**
 * 「关掉思考」在各方言里不是同一个请求，必须区分开：
 * - disable：发送明确关闭开关，是真关（如 `thinking.type=disabled`）
 * - effort_none：接口仍开着，只要求最低强度，服务端可能仍输出思考
 * - omit：没有任何可发送的开关，无法保证关闭
 * - unsupported：服务端强制思考，不应提供关闭选项
 */
export type ThinkingOffMode = "disable" | "effort_none" | "omit" | "unsupported"

export interface RuntimeModelService {
  name: string
  base_url: string
  api_key_configured: boolean
  thinking_request_format: ThinkingRequestFormat
  effective_thinking_request_format: Exclude<ThinkingRequestFormat, "auto">
  thinking_off_mode: ThinkingOffMode
  thinking_off_mode_label: string
  thinking_off_supported: boolean
  auth_mode: ModelAuthMode
  /** 服务级方言只是新增模型条目时的默认值，模型级选择优先。 */
  dialect: string
  suggested_dialect: string
  suggested_matched_by: DialectMatchedBy
  suggested_evidence: string
}

export type DialectMatchedBy = "explicit" | "backend" | "base_url" | "model" | "fallback"

export interface DialectOption {
  id: string
  label: string
  thinking_request_format: string
  thinking_off_mode: ThinkingOffMode
  thinking_off_mode_label: string
  thinking_off_supported: boolean
  supported_reasoning_levels: string[]
  reasoning_effort_map: Record<string, string | null>
}

export interface RuntimeModelDetails {
  id: string
  label: string
  display_name: string
  enabled: boolean
  chat_availability: "unknown" | "available" | "unsupported" | "unhealthy"
  disabled_reason: string
  disabled_by: "admin" | "system" | null
  disabled_at: string | null
  context_window: number
  supports_text: boolean
  supports_vision: boolean
  supports_reasoning: boolean
  reasoning_capability_probed: boolean
  /** "" 表示跟随服务默认；effective_* 是实际生效值。 */
  dialect: string
  effective_dialect: string
  dialect_matched_by: DialectMatchedBy
  dialect_evidence: string
  supported_reasoning_levels: string[]
  reasoning_level: string
  reasoning_effort_map: Record<string, string | null>
  effective_reasoning_effort_map: Record<string, string | null>
  /** "" 表示跟随方言推导；探测出服务端强制思考时为 "unsupported"。 */
  thinking_off_mode: string
  /** 后端解析后的关闭方式，已包含 Provider 级的 format 覆盖。 */
  effective_thinking_off_mode: ThinkingOffMode
  supports_developer_role: boolean
  supports_reasoning_effort: boolean
  supports_stream_usage: boolean
  max_tokens: number | null
  max_tokens_field: string
  effective_max_tokens_field: string
  temperature: number | null
  top_p: number | null
  send_tool_choice: boolean | null
  tool_choice: "omit" | "auto" | "required" | "none"
  extra_body: Record<string, unknown> | null
  probed_at: string | null
  probe_summary: string | null
}

export interface RuntimeModelConfig {
  id: string
  provider_id?: string
  provider_name?: string
  model: RuntimeModelDetails
  source: "gateway" | "admin"
  overridden: boolean
}

export interface RuntimeProviderConfig {
  id: string
  name: string
  service: RuntimeModelService
  enabled: boolean
  headers: Record<string, string>
  model_count: number
  last_synced_at: string | null
  last_sync_error: string | null
}

export interface RuntimeModelConfigCollection {
  service: RuntimeModelService
  providers?: RuntimeProviderConfig[]
  active_provider_id?: string
  items: RuntimeModelConfig[]
  dialects: DialectOption[]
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
  provider_id?: string | null
  display_name?: string
  enabled?: boolean
  context_window: number | null
  supports_text?: boolean
  supports_vision: boolean
  supports_reasoning?: boolean
  reasoning_capability_probed?: boolean
  dialect?: string
  reasoning_level?: string
  reasoning_effort_map?: Record<string, string | null>
  supports_developer_role?: boolean | null
  supports_reasoning_effort?: boolean | null
  supports_stream_usage?: boolean | null
  max_tokens?: number | null
  max_tokens_field?: string
  temperature?: number | null
  top_p?: number | null
  send_tool_choice?: boolean | null
  tool_choice?: "omit" | "auto" | "required" | "none"
  extra_body?: Record<string, unknown> | null
}

export interface UpdateRuntimeProvider {
  name: string
  service: UpdateRuntimeModelService
  headers?: Record<string, string>
  enabled?: boolean
}

export type ProbeStatus = "pass" | "fail" | "warn" | "skip"

export interface ProbeResult {
  id: string
  title: string
  status: ProbeStatus
  conclusion: string
  detail: string
  request: unknown
  response: unknown
  suggests: Record<string, unknown>
}

export interface ProbeReport {
  model: string
  base_url: string
  /** true=严格后端（拒绝未知字段），false=宽松后端（静默吞掉）。 */
  strict_backend: boolean | null
  results: ProbeResult[]
  suggested_config: Record<string, unknown>
  warnings: string[]
  credential: string
  /** 探测到的思考格式对应的方言，应用时直接写入模型配置。 */
  suggested_dialect: string
}

export type ProbeRunStatus = "queued" | "running" | "completed" | "failed"

export interface ProbeRun {
  id: string
  model_id: string
  status: ProbeRunStatus
  current_step: number
  total_steps: number
  current_title: string
  completed_results: ProbeResult[]
  report: ProbeReport | null
  error: string | null
  credential: string
}

export interface DryRunResult {
  request_body: Record<string, unknown>
  request_url: string
  /** 这个请求会用哪个身份发出：平台固定密钥还是发起人自己的访问令牌。 */
  credential: string
  decision_trace: Record<string, unknown>
  repairs: Array<{ kind: string; detail: string }>
}

export interface ApplyProbeRequest {
  model_id: string
  dialect?: string
  max_tokens_field?: string
  send_tool_choice?: boolean | null
  supports_text?: boolean | null
  supports_vision?: boolean | null
  supports_reasoning?: boolean | null
  supports_stream_usage?: boolean | null
  reasoning_effort_map?: Record<string, string | null>
  chat_availability?: "available" | "unsupported" | "unhealthy"
  summary?: string
}

export interface UpdateRuntimeModelConfig {
  model: UpdateModelDetails
}

export interface ModelConfigProbe {
  model_id: string
}

export interface ModelCandidatesRequest {
  service: UpdateRuntimeModelService
  headers?: Record<string, string>
  /** 编辑已保存 Provider 时传其 ID，草稿未填密钥时复用该 Provider 的已存密钥。 */
  provider_id?: string | null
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

export function createRuntimeProvider(
  provider: UpdateRuntimeProvider,
): Promise<RuntimeModelConfigCollection> {
  return apiFetch<RuntimeModelConfigCollection>("/api/admin/model-config/providers", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(provider),
  })
}

export function updateRuntimeProvider(
  providerId: string,
  provider: UpdateRuntimeProvider,
): Promise<RuntimeModelConfigCollection> {
  return apiFetch<RuntimeModelConfigCollection>(
    `/api/admin/model-config/providers/${encodeURIComponent(providerId)}`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(provider),
    },
  )
}

export function syncRuntimeProvider(
  providerId: string,
): Promise<RuntimeModelConfigCollection> {
  return apiFetch<RuntimeModelConfigCollection>(
    `/api/admin/model-config/providers/${encodeURIComponent(providerId)}/sync`,
    { method: "POST" },
  )
}

export function syncAllRuntimeProviders(): Promise<RuntimeModelConfigCollection> {
  return apiFetch<RuntimeModelConfigCollection>(
    "/api/admin/model-config/providers/sync-all",
    { method: "POST" },
  )
}

export function deleteRuntimeProvider(
  providerId: string,
): Promise<RuntimeModelConfigCollection> {
  return apiFetch<RuntimeModelConfigCollection>(
    `/api/admin/model-config/providers/${encodeURIComponent(providerId)}`,
    { method: "DELETE" },
  )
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

export function runModelProbeSuite(config: ModelConfigProbe): Promise<ProbeReport> {
  return apiFetch<ProbeReport>("/api/admin/model-config/probe-suite", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(config),
  })
}

export function createModelProbeRun(config: ModelConfigProbe): Promise<ProbeRun> {
  return apiFetch<ProbeRun>("/api/admin/model-config/probe-runs", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(config),
  })
}

export function getModelProbeRun(runId: string): Promise<ProbeRun> {
  return apiFetch<ProbeRun>(`/api/admin/model-config/probe-runs/${encodeURIComponent(runId)}`)
}

export function applyModelProbeSuite(
  request: ApplyProbeRequest,
): Promise<RuntimeModelConfigCollection> {
  return apiFetch<RuntimeModelConfigCollection>("/api/admin/model-config/probe-suite/apply", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(request),
  })
}

export interface DryRunRequest extends ModelConfigProbe {
  /** 未保存的参数草稿：预览跟随表单实时更新，不落库。 */
  draft_params?: Record<string, unknown>
}

export function dryRunModelRequest(config: DryRunRequest): Promise<DryRunResult> {
  return apiFetch<DryRunResult>("/api/admin/model-config/dry-run", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(config),
  })
}
