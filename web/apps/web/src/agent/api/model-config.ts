import { apiFetch } from "./client"

/** Administrator surface. The user's own configuration mirrors the same routes. */
export const ADMIN_MODEL_CONFIG_BASE = "/api/admin/model-config"
export const USER_MODEL_CONFIG_BASE = "/api/users/me/model-config"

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
  dialect: string
  effective_dialect: string
  dialect_matched_by: DialectMatchedBy
  dialect_evidence: string
  supported_reasoning_levels: string[]
  reasoning_level: string
  reasoning_effort_map: Record<string, string | null>
  effective_reasoning_effort_map: Record<string, string | null>
  thinking_off_mode: string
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
  provider_errors?: Record<string, string>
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
  proxy_url?: string
  verify_ssl?: boolean
  models?: UpdateRuntimeModelConfig["model"][]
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
  strict_backend: boolean | null
  results: ProbeResult[]
  suggested_config: Record<string, unknown>
  warnings: string[]
  credential: string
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
  provider_id?: string | null
  proxy_url?: string
  verify_ssl?: boolean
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
  return apiFetch<RuntimeModelConfigCollection>(ADMIN_MODEL_CONFIG_BASE)
}

export function updateRuntimeModelService(
  service: UpdateRuntimeModelService,
): Promise<RuntimeModelConfigCollection> {
  return apiFetch<RuntimeModelConfigCollection>(`${ADMIN_MODEL_CONFIG_BASE}/service`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(service),
  })
}

export function createRuntimeProvider(
  provider: UpdateRuntimeProvider,
): Promise<RuntimeModelConfigCollection> {
  return apiFetch<RuntimeModelConfigCollection>(`${ADMIN_MODEL_CONFIG_BASE}/providers`, {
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
    `${ADMIN_MODEL_CONFIG_BASE}/providers/${encodeURIComponent(providerId)}`,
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
    `${ADMIN_MODEL_CONFIG_BASE}/providers/${encodeURIComponent(providerId)}/sync`,
    { method: "POST" },
  )
}

export function syncAllRuntimeProviders(): Promise<RuntimeModelConfigCollection> {
  return apiFetch<RuntimeModelConfigCollection>(
    `${ADMIN_MODEL_CONFIG_BASE}/providers/sync-all`,
    { method: "POST" },
  )
}

export function deleteRuntimeProvider(
  providerId: string,
): Promise<RuntimeModelConfigCollection> {
  return apiFetch<RuntimeModelConfigCollection>(
    `${ADMIN_MODEL_CONFIG_BASE}/providers/${encodeURIComponent(providerId)}`,
    { method: "DELETE" },
  )
}

export function createRuntimeModelConfig(
  config: UpdateRuntimeModelConfig,
): Promise<RuntimeModelConfigCollection> {
  return apiFetch<RuntimeModelConfigCollection>(ADMIN_MODEL_CONFIG_BASE, {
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
    `${ADMIN_MODEL_CONFIG_BASE}/models/${encodeURIComponent(configId)}`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(config),
    },
  )
}

export function deleteRuntimeModelConfig(configId: string): Promise<RuntimeModelConfigCollection> {
  return apiFetch<RuntimeModelConfigCollection>(
    `${ADMIN_MODEL_CONFIG_BASE}/models/${encodeURIComponent(configId)}`,
    { method: "DELETE" },
  )
}

export function setDefaultRuntimeModelConfig(
  configId: string,
): Promise<RuntimeModelConfigCollection> {
  return apiFetch<RuntimeModelConfigCollection>(`${ADMIN_MODEL_CONFIG_BASE}/default`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model_id: configId }),
  })
}

export function clearDefaultRuntimeModelConfig(): Promise<RuntimeModelConfigCollection> {
  return apiFetch<RuntimeModelConfigCollection>(`${ADMIN_MODEL_CONFIG_BASE}/default/reset`, {
    method: "PUT",
  })
}

export function detectContextWindow(
  config: ModelConfigProbe,
): Promise<ContextWindowDetectionResult> {
  return apiFetch<ContextWindowDetectionResult>(`${ADMIN_MODEL_CONFIG_BASE}/detect-context-window`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(config),
  })
}

export function listModelCandidates(
  config: ModelCandidatesRequest,
): Promise<ModelCandidatesResult> {
  return apiFetch<ModelCandidatesResult>(`${ADMIN_MODEL_CONFIG_BASE}/candidates`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(config),
  })
}

export function testRuntimeModelConfig(config: ModelConfigProbe): Promise<ModelConfigTestResult> {
  return apiFetch<ModelConfigTestResult>(`${ADMIN_MODEL_CONFIG_BASE}/test`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(config),
  })
}

export function runModelProbeSuite(config: ModelConfigProbe): Promise<ProbeReport> {
  return apiFetch<ProbeReport>(`${ADMIN_MODEL_CONFIG_BASE}/probe-suite`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(config),
  })
}

export function createModelProbeRun(config: ModelConfigProbe): Promise<ProbeRun> {
  return apiFetch<ProbeRun>(`${ADMIN_MODEL_CONFIG_BASE}/probe-runs`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(config),
  })
}

export function getModelProbeRun(runId: string): Promise<ProbeRun> {
  return apiFetch<ProbeRun>(`${ADMIN_MODEL_CONFIG_BASE}/probe-runs/${encodeURIComponent(runId)}`)
}

export function applyModelProbeSuite(
  request: ApplyProbeRequest,
): Promise<RuntimeModelConfigCollection> {
  return apiFetch<RuntimeModelConfigCollection>(`${ADMIN_MODEL_CONFIG_BASE}/probe-suite/apply`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(request),
  })
}

export interface DryRunRequest extends ModelConfigProbe {
  draft_params?: Record<string, unknown>
}

export function dryRunModelRequest(config: DryRunRequest): Promise<DryRunResult> {
  return apiFetch<DryRunResult>(`${ADMIN_MODEL_CONFIG_BASE}/dry-run`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(config),
  })
}

/**
 * The user's own model configuration. The routes mirror the administrator's, so
 * each call reuses the same shape and only swaps the base path.
 */
export const userModelConfigApi = {
  base: USER_MODEL_CONFIG_BASE,
  // The collection is mounted as a sub-application root, so it only answers at
  // the trailing-slash path. Without it the request 404s after a redirect.
  get: (): Promise<RuntimeModelConfigCollection> =>
    apiFetch<RuntimeModelConfigCollection>(`${USER_MODEL_CONFIG_BASE}/`),
  createProvider: (provider: UpdateRuntimeProvider): Promise<RuntimeModelConfigCollection> =>
    apiFetch<RuntimeModelConfigCollection>(`${USER_MODEL_CONFIG_BASE}/providers`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(provider),
    }),
  updateProvider: (
    providerId: string,
    provider: UpdateRuntimeProvider,
  ): Promise<RuntimeModelConfigCollection> =>
    apiFetch<RuntimeModelConfigCollection>(
      `${USER_MODEL_CONFIG_BASE}/providers/${encodeURIComponent(providerId)}`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(provider),
      },
    ),
  deleteProvider: (providerId: string): Promise<RuntimeModelConfigCollection> =>
    apiFetch<RuntimeModelConfigCollection>(
      `${USER_MODEL_CONFIG_BASE}/providers/${encodeURIComponent(providerId)}`,
      { method: "DELETE" },
    ),
  // Same trailing-slash rule as `get`: POST to the slashless path is redirected
  // and arrives as a GET, so the model would never be created.
  createModel: (model: UpdateRuntimeModelConfig): Promise<RuntimeModelConfigCollection> =>
    apiFetch<RuntimeModelConfigCollection>(`${USER_MODEL_CONFIG_BASE}/`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(model),
    }),
  updateModel: (
    modelId: string,
    model: UpdateRuntimeModelConfig,
  ): Promise<RuntimeModelConfigCollection> =>
    apiFetch<RuntimeModelConfigCollection>(
      `${USER_MODEL_CONFIG_BASE}/models/${encodeURIComponent(modelId)}`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(model),
      },
    ),
  deleteModel: (modelId: string): Promise<RuntimeModelConfigCollection> =>
    apiFetch<RuntimeModelConfigCollection>(
      `${USER_MODEL_CONFIG_BASE}/models/${encodeURIComponent(modelId)}`,
      { method: "DELETE" },
    ),
  listCandidates: (config: ModelCandidatesRequest): Promise<ModelCandidatesResult> =>
    apiFetch<ModelCandidatesResult>(`${USER_MODEL_CONFIG_BASE}/candidates`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(config),
    }),
  test: (config: ModelConfigProbe): Promise<ModelConfigTestResult> =>
    apiFetch<ModelConfigTestResult>(`${USER_MODEL_CONFIG_BASE}/test`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(config),
    }),
  runProbeSuite: (config: ModelConfigProbe): Promise<ProbeReport> =>
    apiFetch<ProbeReport>(`${USER_MODEL_CONFIG_BASE}/probe-suite`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(config),
    }),
  applyProbeSuite: (request: ApplyProbeRequest): Promise<RuntimeModelConfigCollection> =>
    apiFetch<RuntimeModelConfigCollection>(`${USER_MODEL_CONFIG_BASE}/probe-suite/apply`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(request),
    }),
}
