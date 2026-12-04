import { BladeApiError, extractErrorDetail } from "../rest"
import { isLocalConnectorName } from "./connectors"
import type { BackgroundTask, BackgroundTaskStopResult } from "../schemas/background"
import type { TurnProjection } from "../schemas/projection"
import type { McpAppArchive } from "../schemas/mcp-app"
import { DEFAULT_REPLAY_SPEED } from "../schemas/session"
import type {
  PublishedSolutionRef,
  ReplayMode,
  ReplayPreset,
  ReplayPreview,
  ReplaySettings,
  ReplaySpeed,
  ReplayToolAction,
  SessionDetail,
  SessionInfo,
} from "../schemas/session"
import type {
  McpAppContextState,
  McpAppContextUpdate,
} from "../schemas/mcp-app"
import type { Task } from "../schemas/task"
import type { BladeClient, UploadProgress } from "../blade-client"
import type { AgentSession } from "../session/agent-session"
import {
  SessionSetupError,
  type SessionDefinition,
  type SkillDefinition,
  type SolutionDefinition,
} from "../session/definition"
import type { SessionProfile } from "../types/sdk-profile"

export type CompactionPreference = "default" | "economical"

export interface FileOpenerInstance {
  token: string
  title: string
  html: string
  resourceMeta: Record<string, unknown>
  appToolNames: string[]
  file: { path: string; name: string; revision: string }
}

export interface SessionPlugin {
  /** Technical ID: always used for paths, authorization, caching and calls. */
  name: string
  /** Business name declared by the package; null falls back to `name`. */
  display_name?: string | null
  /**
   * Opaque content token for the package-local icon, or null when the plugin
   * ships none. Pass it to `fetchSessionPluginIcon`; never used as a path.
   */
  icon?: string | null
  /** Whether BH lists this plugin for the current user; null means BH was unavailable. */
  installed: boolean | null
  /**
   * Configuration standing as the list could determine it without reading the
   * user's Home: `unchecked` means nobody has looked yet, never "configured".
   */
  config?: SessionPluginConfigSummary
  /** Persisted session choice, independent of preparation success. */
  active: boolean
  /** Previously prepared skills may remain after deselection. */
  projected: boolean
  projection_source?: string | null
  status: string
  reason?: string | null
}

/** Selection/preparation result; installed facts are obtained from the BH-backed list. */
export type SessionPluginActivation = Pick<SessionPlugin, "name" | "active" | "status" | "reason">

/**
 * How a plugin's user configuration stands.
 *
 * `not_required` — the package ships no config schema, the plugin keeps its old
 * behaviour. `required` — a schema exists but the stored configuration is
 * missing or does not validate. `configured` — stored configuration validates.
 * `error` — the declaration itself is unusable.
 */
export type SessionPluginConfigStateName = "not_required" | "required" | "configured" | "error"

/** List-level view: `unchecked` means nobody has read this user's file yet. */
export type SessionPluginConfigSummary =
  | SessionPluginConfigStateName
  | "unchecked"

export interface SessionPluginConfigError {
  /** JSON Pointer of the offending field. */
  path: string
  /** Value-free message; the platform never echoes submitted secrets. */
  message: string
}

export interface SessionPluginHostState {
 digest: string
 revision: string
 state: string
 reason: string
 restarts: number
 recent?: string[]
}

export interface SessionPluginConfigState {
  state: SessionPluginConfigStateName
  reason: string | null
  /** The package-declared JSON Schema (Draft 2020-12), or null. */
  schema: Record<string, unknown> | null
  /** Stored values with `writeOnly` properties removed. */
  values: Record<string, unknown>
  /** JSON Pointers of `writeOnly` properties that currently hold a value. */
  write_only: string[]
  /** Opaque revision for optimistic concurrency; null when nothing is stored. */
  revision: string | null
  errors: SessionPluginConfigError[]
  auth_status?: "login_required" | "ready" | "expired"
  global_ready?: boolean
}

export interface SessionPluginConfigSet {
  /** JSON Pointer; arrays are replaced as a whole. */
  path: string
  value: unknown
}

export interface SessionPluginConfigUpdate {
  /** Omit (or pass null) to publish unconditionally. */
  expected_revision?: string | null
  set?: SessionPluginConfigSet[]
  remove?: string[]
}

export interface CreateSessionRequest {
  /** Notification owner. Built-in Web declares ui; external applications default to sdk. */
  initiator?: "ui" | "sdk"
  /** 认证创建独立匿名沙盒；链接持有者可继续聊天，不继承个人资源。 */
  anonymous?: boolean
  intent?: string
  /** 正式 Solution 来源。Hub 使用 { source: "hub", org, name }。 */
  solution_ref?: PublishedSolutionRef
  /** @deprecated 请使用结构化的 solution_ref；继续支持以保证现有 SDK 调用无感升级。 */
  solution_id?: string
  /** 从已有会话复制其不可变 Solution 与 Skill 运行快照。 */
  solution_snapshot_session_id?: string
  biz_role_id?: string | null
  model?: string | null
  enable_thinking?: boolean | null
  memory_enabled?: boolean | null
  env?: Record<string, string>
  /** Pass ["platform:schedule"] to disable BA scheduled work for this session. */
  disable_tools?: string[] | null
  mcp_sources?: McpSourceConfig[]
  /** 此会话的所有普通轮次直接执行工具，不弹审批。 */
  skip_confirmations?: boolean
  session_solution_files?: { path: string; content: string }[]
  session_solution_asset_id?: string | null
  compaction_ratio?: number | null
  compaction_preference?: CompactionPreference
  chat_group_id?: string | null
  enabled_plugin_ids?: string[]
  disabled_plugin_ids?: string[]
  excluded_computers?: string[]
  /**
   * 会话运行环境。sandbox 拥有可执行代码的沙盒；lite 只能读写文件。
   * 省略等价于 sandbox，因此现有调用方无需改动。
   */
  runtime_kind?: SessionRuntimeKind
}

/**
 * 会话运行环境。
 * - sandbox：沙盒容器，可执行命令、起服务。
 * - lite：只有文件读写，没有命令执行。
 */
export type SessionRuntimeKind = "sandbox" | "lite"

export interface McpSourceConfig {
  /** Source summary shown before lazy tool discovery. */
  description?: string
  id: string
  url: string
  bearer_token?: string | null
  exposure?: "lazy" | "eager"
  include_tools?: string[] | null
  eager_tools?: string[]
}

/** Sandbox only. Omitted fields are retained; lists/maps replace their previous value. */
export interface UpdateSessionConfigurationRequest {
  version: string
  expected_revision?: number
  solution_ref?: PublishedSolutionRef
  solution_id?: string
  session_solution_files?: { path: string; content: string }[]
  session_solution_asset_id?: string
  biz_role_id?: string
  model?: string
  enable_thinking?: boolean | null
  memory_enabled?: boolean
  env?: Record<string, string>
  disable_tools?: string[]
  mcp_sources?: McpSourceConfig[]
  skip_confirmations?: boolean
  compaction_ratio?: number | null
  compaction_preference?: CompactionPreference
}

export interface SessionConfiguration {
  session_id: string
  version: string | null
  revision: number
  configuration: {
    solution_identity: Record<string, unknown> | null
    solution_version: string | null
    biz_role_id: string | null
    biz_role_version: string | null
    model: string | null
    enable_thinking: boolean | null
    memory_enabled: boolean
    env: Record<string, string>
    disable_tools: string[]
    mcp_sources: Omit<McpSourceConfig, "bearer_token">[]
    skip_confirmations: boolean
    compaction_ratio: number | null
    compaction_preference: CompactionPreference
  }
}

export interface CheckpointNode {
  id: string
  parent_id: string | null
  content_preview: string
  content: string
  timestamp: string
}

export type ContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string; detail?: string } }

export interface HistoryNode {
  id: string
  parent_id: string | null
  kind: string
  role: string
  timestamp: string
  preview: string
  content: string | ContentPart[]
  tool_calls: Array<{
    id?: string
    type?: string
    function?: { name?: string; arguments?: string }
  }> | null
  usage: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number } | null
  total_tokens: number
  token_diff: number
  is_deprecated: boolean
  loop_name: string
}

export interface SessionHistory {
  nodes: HistoryNode[]
  active_branch: string | null
  branches: string[]
  system_prompt_tokens?: number | null
  tools_tokens?: number | null
  tokenizer_model?: string | null
}

export interface SessionHistoryPage {
  nodes: HistoryNode[]
  total: number
}

export interface PaginatedSessionsResult {
  items: SessionInfo[]
  total: number
  limit: number
  offset: number
  content_match_truncated?: boolean
  indexing?: boolean
}

export interface GlobalSearchConversationResult {
  type: "conversation"
  session: SessionInfo
  snippet: string
  matched: "title" | "content"
}

export interface GlobalSearchFileResult {
  type: "file"
  session: SessionInfo
  path: string
  name: string
  snippet: string
  matched: "name" | "path"
}

export type GlobalSearchResultItem =
  | GlobalSearchConversationResult
  | GlobalSearchFileResult

export interface GlobalSearchResult {
  items: GlobalSearchResultItem[]
  truncated: boolean
  indexing: boolean
}

interface ListSessionsPageParams {
  sort?: "created" | "activity"
  limit: number
  offset: number
  solution_id?: string
  solution_registry_id?: string
  q?: string
  chat_group_id?: string
}

export interface SkillDevSession {
  session: SessionInfo
  skill_id: string
  display_name: string
  skill_description: string
}

export interface ShareLinkResult {
  token: string
  url: string
  expires_at: string | null
}

export interface SessionContextStats {
  tokens_used: number
  context_window: number
  compaction_ratio: number
}

export interface SessionTurnsPage {
  /** Durable boundary of the complete projection, independent of pagination. */
  logCursor?: { afterLogSeq: number; epoch: number }
  turns: TurnProjection[]
  nextBefore: string | null
  currentMode: "planning" | "executing"
}

/** `getSessionTurnsPage` 的取数参数：向后翻页（before）或从某条发言定位（fromEntryId）。 */
export interface SessionTurnsQuery {
  limit?: number
  before?: string
  /**
   * 从这条用户发言开始、一直到最新。服务端按当前分支校验它，命中不了不会回空页
   * （`entry_not_found` / `entry_not_in_branch`），窗口首条就是这条发言，它的
   * `nextBefore` 可以继续当 `before` 往上翻。
   */
  fromEntryId?: string
}

/**
 * 服务端明确说这条发言不在当前分支上（`entry_not_found` / `entry_not_in_branch`），
 * 和"这次没取到"（网络 / 5xx / 鉴权）分开：前者说明这个定位目标已经没了，后者只说明这次失败。
 */
export function isEntryGoneError(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status
  return status === 404 || status === 409
}

/** 分段里的一次用户发言（脉络展开后的一项）。 */
export interface SessionTurnIndexEntry {
  entryId: string
  preview: string
  createdAt: string | null
  /** AskUserQuestion 的应答：消息列表里没有独立行，点它定位不到。 */
  answer?: boolean
}

/** 这一段交付的产物（文件 / 链接），与 post_chat_followup.final_artifacts 同形。 */
export interface SessionTurnIndexArtifact {
  kind: "file" | "link"
  target: string
  label: string
}

/** 侧栏「消息历史」的一条：一个小结分段的头。 */
export interface SessionTurnIndexItem {
  entryId: string
  preview: string
  recaption?: string
  /** 这一段交付的产物，脉络卡片上直接列出来。 */
  artifacts?: SessionTurnIndexArtifact[]
  createdAt: string | null
  /** 这一段（从上一个小结之后到本小结）里的每一次用户发言。 */
  entries?: SessionTurnIndexEntry[]
}

export interface SessionTurnIndex {
  sessionId: string
  items: SessionTurnIndexItem[]
}

export interface HistoricalCommand {
  deliveryId: string
  toolCallId?: string
  action: string
  payload?: unknown
}

export type ResultFeedbackReason =
  | "not_solved"
  | "inaccurate"
  | "incomplete"
  | "needs_major_changes"
  | "too_slow"
  | "other"

export interface ResultFeedback {
  session_id: string
  assistant_entry_id: string
  surface: "chat" | "software_factory" | "unknown"
  project_id: string | null
  helpful: boolean
  reason: ResultFeedbackReason | null
  created_at: string
  updated_at: string
}

export interface FileEntry {
  name: string
  path: string
  is_dir: boolean
  created_at: number
  tags?: string[]
}

export type UploadFileEntry = File | { file: File; name: string }

export interface UploadFilesOptions {
  onProgress?: (progress: UploadProgress) => void
}

export interface AppCliDefinition {
  /** 智能体在 Bash 中直接执行的业务命令名，例如 `library`。 */
  command: string
  /** Python 脚本由沙盒系统 Python 执行；executable 必须是 Linux 可执行文件。 */
  runtime: "python" | "executable"
  /** CLI 文件本身，或浏览器可以读取的 URL。 */
  source: Blob | string | URL
  /** source 是普通 Blob 时使用的上传文件名。 */
  filename?: string
}

export interface AppCliAttachment {
  command: string
  runtime: "python" | "executable"
  digest: string
}

export interface ImportPreviewSkill {
  name: string
  description: string
  path: string
}

/** Legacy archive decode shape only; custom scenario scripts are never executed. */
export interface ImportPreviewScenario {
  scenario?: { name?: string }
  skills?: string[]
  preview_urls?: string[]
  init_script?: string
  generated_at?: string
}

export interface ImportPreview {
  user_messages: string[]
  turn_count: number
  skills: ImportPreviewSkill[]
  /** Retained for older responses. Current servers always return null. */
  scenario: ImportPreviewScenario | null
}

export interface ImportSessionOptions {
  /** 导入后改用这个正式 Solution 的最新版。 */
  solution_ref?: PublishedSolutionRef
  /** 导入后改用已有会话的完整运行快照。 */
  solution_snapshot_session_id?: string
}

function toCreateSessionPayload(request: CreateSessionRequest) {
  const solutionRef = request.solution_ref ?? externalSolutionRef(request.solution_id)
  return {
    intent: request.intent ?? "",
    // The server defaults to sdk; older APIs reject even this redundant field.
    initiator: request.initiator === "sdk" ? undefined : request.initiator,
    anonymous: request.anonymous,
    solution_id: solutionRef ? undefined : request.solution_id,
    solution_ref: solutionRef,
    biz_role_id: request.biz_role_id ?? null,
    model: request.model ?? null,
    enable_thinking: request.enable_thinking ?? null,
    memory_enabled: request.memory_enabled ?? null,
    env: request.env,
    enabled_plugin_ids: request.enabled_plugin_ids,
    disable_tools: request.disable_tools ?? null,
    mcp_sources: request.mcp_sources,
    skip_confirmations: request.skip_confirmations,
    session_solution_asset_id: request.session_solution_asset_id ?? null,
    session_solution_files: request.session_solution_files,
    solution_snapshot_session_id: request.solution_snapshot_session_id ?? null,
    compaction_ratio: request.compaction_ratio ?? null,
    compaction_preference: request.compaction_preference === "default" ? undefined : request.compaction_preference,
    ...(request.chat_group_id ? { chat_group_id: request.chat_group_id } : {}),
    // Omitted rather than defaulted: the server's default is sandbox, and
    // sending an explicit value would make every existing caller's payload
    // differ from what it sent before.
    ...(request.runtime_kind && request.runtime_kind !== "sandbox"
      ? { runtime_kind: request.runtime_kind }
      : {}),
  }
}

const builtinSolutionIds = new Set([
  "app-dev",
  "general_chat",
  "night_build",
  "scheduled_tasks",
  "skill_editor",
  "smart_bid",
  "solution_generate",
])

function externalSolutionRef(
  solutionId: string | undefined,
): PublishedSolutionRef | undefined {
  if (!solutionId) return undefined
  const normalized = solutionId === "default" ? "general_chat" : solutionId.trim()
  if (builtinSolutionIds.has(normalized)) {
    return { source: "builtin", name: normalized }
  }
  const parts = normalized.split("/")
  if (parts.length === 2 && parts.every(Boolean)) {
    return { source: "hub", org: parts[0], name: parts[1] }
  }
  return undefined
}

export class SessionsResource {
  private readonly pendingImages = new Map<string, Promise<Blob>>()

  /** Fetch an immutable message image using this client's authenticated identity. */
  fetchImage(sessionId: string, assetId: string, preview = true): Promise<Blob> {
    return this.fetchImagePath(`/api/sessions/${encodeURIComponent(sessionId)}/media/${encodeURIComponent(assetId)}`, preview)
  }

  /** Fetch a public-share image; the server validates the share token on every request. */
  fetchSharedImage(token: string, assetId: string, preview = true): Promise<Blob> {
    return this.fetchImagePath(`/api/share/${encodeURIComponent(token)}/media/${encodeURIComponent(assetId)}`, preview)
  }

  private fetchImagePath(resource: string, preview: boolean): Promise<Blob> {
    const path = `${resource}${preview ? "?variant=preview" : ""}`
    const identity = this.client.buildAuthedUrl(path)
    const existing = this.pendingImages.get(identity)
    if (existing) return existing
    const pending = this.client.blob("GET", path).finally(() => this.pendingImages.delete(identity))
    this.pendingImages.set(identity, pending)
    return pending
  }

  constructor(private client: BladeClient) {}

  openFileOpener(sessionId: string, body: { plugin: string; opener: string; path: string }, init?: RequestInit): Promise<FileOpenerInstance> {
    return this.client.jsonFromInit(`/api/sessions/${encodeURIComponent(sessionId)}/file-openers:open`, {
      ...init, method: "POST", body: JSON.stringify(body),
    })
  }

  callFileOpener(sessionId: string, body: {
    token: string; request_id: string; name: string; arguments: Record<string, unknown>
    file?: "read" | "save"; base_revision?: string
  }, init?: RequestInit): Promise<{ response: Record<string, unknown>; file?: { revision: string } }> {
    return this.client.jsonFromInit(`/api/sessions/${encodeURIComponent(sessionId)}/file-openers:call`, {
      ...init, method: "POST", body: JSON.stringify(body),
    })
  }

  getMcpApp(sessionId: string, sourceId: string, init?: RequestInit): Promise<McpAppArchive> {
    return this.client.jsonFromInit(`/api/sessions/${encodeURIComponent(sessionId)}/mcp-apps/${encodeURIComponent(sourceId)}`, init)
  }

  onMcpAppChanged(sessionId: string, sourceId: string, listener: () => void): () => void {
    let socket = this.client.socket()
    const changed = (payload: { session_id: string; source_id: string }) => {
      if (payload.session_id === sessionId && payload.source_id === sourceId) listener()
    }
    socket.on("mcp-app:changed", changed)
    socket.on("connect", listener)
    const off = this.client.onSocketReplaced(() => {
      socket.off("mcp-app:changed", changed)
      socket.off("connect", listener)
      socket = this.client.socket()
      socket.on("mcp-app:changed", changed)
      socket.on("connect", listener)
    })
    return () => {
      off()
      socket.off("mcp-app:changed", changed)
      socket.off("connect", listener)
    }
  }

  callMcpApp(sessionId: string, sourceId: string, request: {
    request_id: string; name: string; arguments: Record<string, unknown>
  }, init?: RequestInit): Promise<{ response: Record<string, unknown>; replayed: boolean }> {
    return this.client.jsonFromInit(`/api/sessions/${encodeURIComponent(sessionId)}/mcp-apps/${encodeURIComponent(sourceId)}/calls`, {
      ...init, method: "POST", body: JSON.stringify(request),
    })
  }

  /**
   * 连接一个已存在的会话，返回实时会话对象 AgentSession
   * （自动完成历史加载、Socket.IO 订阅、断线重连补数）。
   */
  connect(sessionId: string): Promise<AgentSession> {
    return this.client.hub.connect(sessionId)
  }

  listSessionPlugins(sessionId: string, init?: RequestInit): Promise<{ plugins: SessionPlugin[]; sync_version: number; sync_pending: boolean }> {
    return this.client.jsonFromInit(`/api/sessions/${encodeURIComponent(sessionId)}/plugins`, init)
  }

  setSessionPluginActivation(sessionId: string, name: string, active: boolean, init?: RequestInit): Promise<{ plugin: SessionPluginActivation; sync_version: number }> {
    const kind = isLocalConnectorName(name) ? "connectors" : "plugins"
    return this.client.jsonFromInit(`/api/sessions/${encodeURIComponent(sessionId)}/${kind}/${encodeURIComponent(name)}:activation`, { method: "POST", body: JSON.stringify({ active }), ...init })
  }

  /**
   * Fetch a plugin's package-local icon as bytes.
   *
   * The request carries the client's own bearer credentials, so callers turn
   * the blob into an object URL instead of pointing `<img>` at an API path and
   * hoping the request is authenticated.
   */
  fetchSessionPluginIcon(sessionId: string, name: string): Promise<Blob> {
    return this.client.blob("GET", `/api/sessions/${encodeURIComponent(sessionId)}/plugins/${encodeURIComponent(name)}/icon`)
  }

  /** Authenticated URL for the icon; useful where a blob URL cannot be used. */
  sessionPluginIconUrl(sessionId: string, name: string): string {
    return this.client.buildAuthedUrl(`/api/sessions/${encodeURIComponent(sessionId)}/plugins/${encodeURIComponent(name)}/icon`)
  }

  /**
   * 准备一个插件的配置：把包准备好并读出用户的配置契约，**不启用**它。
   *
   * 开启插件前必须先走这一步：缺配置时用户只会看到配置表单，服务端不会先把
   * active 持久化成 true 再靠补偿关掉。它不修改会话的插件选择、不连接 MCP。
   */
  prepareSessionPluginConfig(sessionId: string, name: string, init?: RequestInit): Promise<{ plugin: string; config: SessionPluginConfigState }> {
    return this.client.jsonFromInit(
      `/api/sessions/${encodeURIComponent(sessionId)}/plugins/${encodeURIComponent(name)}:prepare-config`,
      { method: "POST", ...init },
    )
  }

  /**
   * Read a plugin's configuration contract and the user's stored values.
   *
   * Secrets are never returned: `write_only` lists the pointers that hold one.
   */
  getSessionPluginConfig(sessionId: string, name: string, init?: RequestInit, scope: "personal" | "global" = "personal"): Promise<{ plugin: string; config: SessionPluginConfigState; can_configure_global?: boolean; host?: SessionPluginHostState | null }> {
    return this.client.jsonFromInit(`/api/sessions/${encodeURIComponent(sessionId)}/plugins/${encodeURIComponent(name)}/config?scope=${scope}`, init)
  }

  /**
   * Save explicit set/remove operations to encrypted server storage.
   *
   * Fields absent from both lists keep their stored value, so a form never has
   * to round-trip a secret. Rejections preserve the previous values; the
   * shared settings restart only the affected hosted plugin.
   */
  updateSessionPluginConfig(sessionId: string, name: string, update: SessionPluginConfigUpdate, init?: RequestInit, scope: "personal" | "global" = "personal"): Promise<{ plugin: string; config: SessionPluginConfigState }> {
    return this.client.jsonFromInit(`/api/sessions/${encodeURIComponent(sessionId)}/plugins/${encodeURIComponent(name)}/config?scope=${scope}`, { method: "PUT", body: JSON.stringify(update), ...init })
  }

  restartSessionPluginHost(sessionId: string, name: string): Promise<{ host: SessionPluginHostState | null }> {
    return this.client.jsonFromInit(`/api/sessions/${encodeURIComponent(sessionId)}/plugins/${encodeURIComponent(name)}/host`, { method: "POST" })
  }

  /** 创建新会话并直接连接，返回可收发消息的 AgentSession。 */
  async create(request: CreateSessionRequest | SessionDefinition = {}): Promise<AgentSession> {
    if (isSessionDefinition(request)) {
      return this.createDeclared(request)
    }
    const { session_id } = await this.createSessionWithRequest(request)
    return request.anonymous ? this.client.forAnonymousSession(session_id).sessions.connect(session_id) : this.connect(session_id)
  }

  private async createDeclared(definition: SessionDefinition): Promise<AgentSession> {
    const { intent, solution, skills = [], config } = definition
    validateDefinition(definition)
    let solutionRequest: Pick<CreateSessionRequest, "solution_id" | "session_solution_asset_id" | "biz_role_id"> = {}
    try {
      solutionRequest = solution ? await this.prepareSolution(solution) : {}
    } catch (error) {
      throw setupError("solution", "Solution 准备失败", error)
    }

    let session_id: string
    try {
      const created = await this.createSessionWithRequest({
        intent,
        ...solutionRequest,
        model: config?.model,
        enable_thinking: config?.enableThinking,
        memory_enabled: config?.memoryEnabled,
        compaction_ratio: config?.compactionRatio,
        compaction_preference: config?.compactionPreference,
        env: config?.env,
        disable_tools: config?.disableTools,
        mcp_sources: config?.mcpSources,
      })
      session_id = created.session_id
    } catch (error) {
      const assetId = solutionRequest.session_solution_asset_id
      const assetCleaned = await this.cleanupSolutionAsset(assetId)
      const cleanupMessage = assetId
        ? assetCleaned
          ? "；临时 Solution 已清理"
          : `；临时 Solution ${assetId} 清理失败`
        : ""
      throw setupError("session", `会话创建失败${cleanupMessage}`, error)
    }

    let installingSkill = ""
    try {
      for (const skill of skills) {
        installingSkill = skill.name
        await this.client.json("POST", `/api/sessions/${encodeURIComponent(session_id)}/skills:upload`, {
          name: skill.name,
          files: skill.files,
        })
      }
    } catch (error) {
      const sessionCleaned = await this.deleteSession(session_id).then(
        () => true,
        () => false,
      )
      const assetCleaned = await this.cleanupSolutionAsset(solutionRequest.session_solution_asset_id)
      const cleanupMessage = sessionCleaned ? "未完成的会话已清理" : `请手动删除会话 ${session_id}`
      const assetCleanupMessage = assetCleaned ? "" : "；临时 Solution 清理失败"
      throw setupError(
        "skill",
        `Skill "${installingSkill}" 安装失败；${cleanupMessage}${assetCleanupMessage}`,
        error,
        session_id,
      )
    }

    await this.cleanupSolutionAsset(solutionRequest.session_solution_asset_id)

    try {
      return await this.connect(session_id)
    } catch (error) {
      throw setupError("connection", `会话连接失败；可使用 sessionId ${session_id} 重试`, error, session_id)
    }
  }

  private async prepareSolution(
    solution: SolutionDefinition,
  ): Promise<Pick<CreateSessionRequest, "solution_id" | "session_solution_asset_id" | "biz_role_id">> {
    if ("id" in solution) {
      return { solution_id: solution.id, biz_role_id: solution.role ?? null }
    }

    const prepared = await this.client.json<{ asset_id: string }>(
      "POST",
      "/api/session-assets/solutions",
      { files: solution.files },
    )
    return {
      session_solution_asset_id: prepared.asset_id,
      biz_role_id: solution.role ?? null,
    }
  }

  private async cleanupSolutionAsset(assetId?: string | null): Promise<boolean> {
    if (!assetId) return true
    try {
      await this.client.json("DELETE", `/api/session-assets/solutions/${encodeURIComponent(assetId)}`)
      return true
    } catch {
      return false
    }
  }

  private fetchSessionsPage({
    limit,
    offset,
    solution_id,
    solution_registry_id,
    q,
    chat_group_id,
    sort,
  }: ListSessionsPageParams): Promise<PaginatedSessionsResult> {
    const searchParams = new URLSearchParams()
    searchParams.set("limit", String(limit))
    searchParams.set("offset", String(offset))
    if (solution_registry_id) {
      searchParams.set("solution_registry_id", solution_registry_id)
    } else if (solution_id) {
      searchParams.set("solution_id", solution_id)
    }
    const trimmedQuery = q?.trim()
    if (trimmedQuery) searchParams.set("q", trimmedQuery)
    if (chat_group_id) searchParams.set("chat_group_id", chat_group_id)
    if (sort) searchParams.set("sort", sort)
    return this.client.json("GET", `/api/sessions?${searchParams.toString()}`)
  }

  async listSessions(solution_id?: string): Promise<SessionInfo[]> {
    const pageSize = 100
    const sessions: SessionInfo[] = []
    let offset = 0
    while (true) {
      const page = await this.fetchSessionsPage({ limit: pageSize, offset, solution_id })
      sessions.push(...page.items)
      if (sessions.length >= page.total || page.items.length === 0) return sessions
      offset += page.items.length
    }
  }

  listSessionsPaginated(params: ListSessionsPageParams): Promise<PaginatedSessionsResult> {
    return this.fetchSessionsPage(params)
  }

  listSessionsWithSkillData(): Promise<SkillDevSession[]> {
    return this.client.json("GET", "/api/sessions/with-skill-data")
  }

  searchOwnedContent(params: { q: string; limit?: number }, init?: RequestInit): Promise<GlobalSearchResult> {
    const searchParams = new URLSearchParams({ q: params.q.trim() })
    if (params.limit !== undefined) searchParams.set("limit", String(params.limit))
    return this.client.jsonFromInit(`/api/search?${searchParams.toString()}`, { ...init, method: "GET" })
  }

  createSession(
    intent?: string,
  ): Promise<{ session_id: string }> {
    return this.createSessionWithRequest({ intent })
  }

  createSessionWithRequest(request: CreateSessionRequest): Promise<{ session_id: string }> {
    return this.client.json("POST", "/api/sessions", toCreateSessionPayload(request))
  }

  createWithProfile(params: {
    intent: string
    profile: SessionProfile
  }): Promise<{ session_id: string }> {
    const { intent, profile } = params
    return this.createSessionWithRequest({
      intent,
      ...profileToCreateSessionRequest(profile),
    })
  }

  getSession(sessionId: string, init?: RequestInit): Promise<SessionDetail> {
    return this.client.jsonFromInit(`/api/sessions/${sessionId}`, init)
  }

  updateSession(sessionId: string, payload: { intent?: string; chat_group_id?: string | null }): Promise<SessionDetail> {
    return this.client.json("PATCH", `/api/sessions/${sessionId}`, payload)
  }

  getSessionConfiguration(sessionId: string, init?: RequestInit): Promise<SessionConfiguration> {
    return this.client.jsonFromInit(`/api/sessions/${encodeURIComponent(sessionId)}/configuration`, init)
  }

  /** Updates atomically between turns. A running/handoff session returns HTTP 409. */
  updateSessionConfiguration(sessionId: string, request: UpdateSessionConfigurationRequest): Promise<SessionConfiguration> {
    return this.client.json("PATCH", `/api/sessions/${encodeURIComponent(sessionId)}/configuration`, request)
  }

  setSessionEnv(sessionId: string, env: Record<string, string>): Promise<SessionDetail> {
    return this.client.json("PUT", `/api/sessions/${sessionId}/env`, { env })
  }

  pinSession(sessionId: string, pinned: boolean): Promise<SessionInfo> {
    return this.client.json("PATCH", `/api/sessions/${sessionId}/pin`, { pinned })
  }

  startReplaySession(
    sourceSessionId: string,
    speed: ReplaySpeed = DEFAULT_REPLAY_SPEED,
    options?: ReplaySettings & { mode: ReplayMode; preset?: ReplayPreset },
  ): Promise<{ session_id: string }> {
    return this.client.json("POST", `/api/sessions/${sourceSessionId}/replay`, { speed, ...options })
  }

  updateReplaySession(
    sessionId: string,
    payload: ReplaySettings & { speed?: ReplaySpeed; status?: "autonomous"; record_workspace_snapshots?: boolean; tool_action?: ReplayToolAction },
  ): Promise<{ replay_state: SessionInfo["replay_state"] }> {
    return this.client.json("PATCH", `/api/sessions/${sessionId}/replay`, payload)
  }

  /** 查询会话能否作为回放来源；不支持时 reason 可直接展示，用来提前禁用入口。 */
  getReplayPreview(sessionId: string): Promise<ReplayPreview> {
    return this.client.json("GET", `/api/sessions/${sessionId}/replay/preview`)
  }

  updateSharing(sessionId: string, shared: boolean): Promise<{ shared: boolean }> {
    return this.client.json("PATCH", `/api/sessions/${sessionId}/sharing`, { shared })
  }

  updateSessionMemory(sessionId: string, memoryEnabled: boolean): Promise<{ memory_enabled: boolean }> {
    return this.client.json("PATCH", `/api/sessions/${sessionId}/memory`, {
      memory_enabled: memoryEnabled,
    })
  }

  createShare(sessionId: string): Promise<ShareLinkResult> {
    return this.client.json("POST", `/api/sessions/${sessionId}/share`, {})
  }

  revokeShare(sessionId: string, token: string): Promise<{ revoked: boolean }> {
    return this.client.json("DELETE", `/api/sessions/${sessionId}/share/${encodeURIComponent(token)}`)
  }

  async getSharedSession(token: string): Promise<TurnProjection[]> {
    const { turns } = await this.client.jsonFromInit<{ turns: TurnProjection[] }>(
      `/api/share/${encodeURIComponent(token)}?format=turns&plan_format=graph`,
      { credentials: "omit", headers: { Accept: "application/json" } },
    )
    return turns
  }

  getSessionTasks(sessionId: string): Promise<Task[]> {
    return this.client.json("GET", `/api/sessions/${sessionId}/tasks`)
  }

  /** Durable result for this execution; null until its run_end is committed. Owner only. */
  getRunResult<T = unknown>(sessionId: string, runId: string, init?: RequestInit): Promise<SessionRunResult<T> | null> {
    return this.client.jsonFromInit(`/api/sessions/${encodeURIComponent(sessionId)}/runs/${encodeURIComponent(runId)}`, init)
  }

  async getSessionTurns(sessionId: string): Promise<TurnProjection[]> {
    const pages: TurnProjection[][] = []
    const turnIds = new Set<string>()
    const cursors = new Set<string>()
    let before: string | undefined
    do {
      const { turns, nextBefore } = await this.getSessionTurnsPage(sessionId, { limit: 100, before })
      pages.push(turns.filter((turn) => {
        if (turnIds.has(turn.turn_id)) return false
        turnIds.add(turn.turn_id)
        return true
      }))
      if (nextBefore === null) break
      if (turns.length === 0 || turns[0]?.turn_id !== nextBefore || cursors.has(nextBefore)) {
        throw new Error("Session turns cursor did not advance")
      }
      cursors.add(nextBefore)
      before = nextBefore
    } while (before)
    return pages.reverse().flat()
  }

  async getSessionTurnsPage(
    sessionId: string,
    options: SessionTurnsQuery = {},
    init: RequestInit = {},
  ): Promise<SessionTurnsPage> {
    const query = new URLSearchParams({ plan_format: "graph" })
    if (options.limit !== undefined) query.set("limit", String(options.limit))
    if (options.before !== undefined) query.set("before", options.before)
    if (options.fromEntryId !== undefined) query.set("from_entry_id", options.fromEntryId)
    const page = await this.client.jsonFromInit<{
      turns: TurnProjection[]
      next_before: string | null
      current_mode: "planning" | "executing"
      log_cursor?: { after_log_seq: number; epoch: number }
    }>(`/api/sessions/${encodeURIComponent(sessionId)}/turns?${query}`, init)
    return {
      turns: page.turns,
      nextBefore: page.next_before,
      currentMode: page.current_mode,
      ...(page.log_cursor ? { logCursor: { afterLogSeq: page.log_cursor.after_log_seq, epoch: page.log_cursor.epoch } } : {}),
    }
  }

  /**
   * 当前分支上可导航的用户发言目录（消息导航侧栏）。
   *
   * 只回 id、标题和时间：侧栏要列的是**整条会话**的发言，而窗口外的发言 id 只能
   * 从服务端拿；消息体仍然走 `/turns`。
   */
  async getSessionTurnIndex(sessionId: string): Promise<SessionTurnIndex> {
    const index = await this.client.json<{
      session_id: string
      items: Array<{
        entry_id: string
        preview: string
        recaption?: string
        artifacts?: Array<{ kind: string; target: string; label: string }>
        created_at: string | null
        entries?: Array<{ entry_id: string; preview: string; created_at: string | null; answer?: boolean }>
      }>
    }>("GET", `/api/sessions/${encodeURIComponent(sessionId)}/turn-index`)
    return {
      sessionId: index.session_id,
      items: index.items.map((item) => ({
        entryId: item.entry_id,
        preview: item.preview,
        recaption: item.recaption,
        artifacts: item.artifacts?.map((artifact) => ({
          kind: artifact.kind === "link" ? ("link" as const) : ("file" as const),
          target: artifact.target,
          label: artifact.label,
        })),
        createdAt: item.created_at,
        entries: item.entries?.map((entry) => ({
          entryId: entry.entry_id,
          preview: entry.preview,
          createdAt: entry.created_at,
          answer: entry.answer,
        })),
      })),
    }
  }

  getMcpAppContext(sessionId: string, sourceId: string, init?: RequestInit): Promise<McpAppContextState> {
    return this.client.jsonFromInit(`/api/sessions/${encodeURIComponent(sessionId)}/mcp-apps/${encodeURIComponent(sourceId)}/context`, init)
  }

  updateMcpAppContext(sessionId: string, sourceId: string, body: McpAppContextUpdate, init?: RequestInit): Promise<{ status: "accepted"; revision: string }> {
    return this.client.jsonFromInit(`/api/sessions/${encodeURIComponent(sessionId)}/mcp-apps/${encodeURIComponent(sourceId)}/context`, {
      ...init, method: "POST", body: JSON.stringify(body),
    })
  }

  async getSessionTurnCommands(sessionId: string, init?: RequestInit): Promise<HistoricalCommand[]> {
    const commands = await this.client.jsonFromInit<Array<{
      delivery_id: string
      tool_call_id?: string | null
      action: string
      payload?: unknown
    }>>(`/api/sessions/${encodeURIComponent(sessionId)}/turn-commands`, { ...init, method: "GET" })
    return commands.map((command) => ({
      deliveryId: command.delivery_id,
      toolCallId: command.tool_call_id ?? undefined,
      action: command.action,
      payload: command.payload,
    }))
  }

  listResultFeedback(sessionId: string): Promise<ResultFeedback[]> {
    return this.client.json("GET", `/api/sessions/${encodeURIComponent(sessionId)}/feedback`)
  }

  putResultFeedback(
    sessionId: string,
    assistantEntryId: string,
    feedback: { helpful: boolean; reason?: ResultFeedbackReason | null },
  ): Promise<ResultFeedback> {
    return this.client.json(
      "PUT",
      `/api/sessions/${encodeURIComponent(sessionId)}/turns/${encodeURIComponent(assistantEntryId)}/feedback`,
      feedback,
    )
  }

  getSessionContextStats(sessionId: string, init?: RequestInit): Promise<SessionContextStats> {
    return this.client.jsonFromInit(`/api/sessions/${sessionId}/context-stats`, init)
  }

  /** Owner-only consumption evidence across all retained branches. Throws on an invalid response. */
  async getRequestEvidence(sessionId: string, requestId: string, init?: RequestInit): Promise<SessionRequestEvidence> {
    const value = await this.client.jsonFromInit<SessionRequestEvidence>(`/api/sessions/${encodeURIComponent(sessionId)}/history?request_id=${encodeURIComponent(requestId)}`, init)
    if (!value || value.requestId !== requestId || !["consumed", "not_found", "unknown"].includes(value.status) ||
        (value.status === "consumed" ? typeof value.executionId !== "string" || !value.executionId.trim() : value.executionId !== undefined) ||
        ("pre_llm_rejected" in value && (value.status !== "consumed" || value.pre_llm_rejected !== true)) ||
        (value.status === "unknown" && value.reason !== "request_identity_incomplete_or_conflicting")) {
      throw new Error("Invalid request history evidence")
    }
    return value
  }

  getSessionHistory(sessionId: string, init?: RequestInit): Promise<SessionHistory> {
    return this.client.jsonFromInit(`/api/sessions/${sessionId}/history`, init)
  }

  getSessionHistoryPage(sessionId: string, page: { offset: number; limit: number }, init?: RequestInit): Promise<SessionHistoryPage> {
    const query = new URLSearchParams({ offset: String(page.offset), limit: String(page.limit) })
    return this.client.jsonFromInit(`/api/sessions/${encodeURIComponent(sessionId)}/history?${query}`, init)
  }

  getSessionCheckpoints(
    sessionId: string,
    init?: RequestInit,
  ): Promise<{ nodes: CheckpointNode[]; leaf_id: string | null }> {
    return this.client.jsonFromInit(`/api/sessions/${sessionId}/checkpoints`, init)
  }

  checkoutSession(
    sessionId: string,
    checkpointId: string,
    position: "before" | "turn_end",
    mode?: "both" | "conversation" | "code",
    linear?: boolean,
  ): Promise<{
    id: string
    content: string
    position: string
    mode?: string
    files_restored?: boolean
    linear?: boolean
    history_committed?: boolean
    file_checkpoint_cleanup_failed?: boolean
    warning?: string
  }> {
    return this.client.json("POST", `/api/sessions/${sessionId}/checkout`, {
      checkpoint_id: checkpointId,
      position,
      ...(mode ? { mode } : {}),
      ...(linear ? { linear } : {}),
    })
  }

  async rewindSession(sessionId: string, checkpointId: string): Promise<{
    id: string
    content: string
    history_committed?: boolean
    file_checkpoint_cleanup_failed?: boolean
    warning?: string
  }> {
    const result = await this.checkoutSession(sessionId, checkpointId, "before")
    return {
      id: result.id,
      content: result.content,
      ...(result.history_committed !== undefined ? { history_committed: result.history_committed } : {}),
      ...(result.file_checkpoint_cleanup_failed !== undefined
        ? { file_checkpoint_cleanup_failed: result.file_checkpoint_cleanup_failed }
        : {}),
      ...(result.warning !== undefined ? { warning: result.warning } : {}),
    }
  }

  switchBranch(sessionId: string, checkpointId: string): Promise<{ id: string; leaf_id: string }> {
    return this.client.json("POST", `/api/sessions/${sessionId}/switch-branch`, {
      checkpoint_id: checkpointId,
    })
  }

  listAnonymousSessions(): Promise<Array<{ id: string; intent: string; created_at: string; status: string }>> {
    return this.client.json("GET", "/api/anonymous-sessions")
  }

  deleteAnonymousSession(sessionId: string): Promise<{ deleted: boolean }> {
    return this.client.json("DELETE", `/api/anonymous-sessions/${encodeURIComponent(sessionId)}`)
  }

  deleteSession(
    sessionId: string,
    options?: { deleteWorkspace?: boolean },
  ): Promise<{ deleted: boolean; workspace_deleted?: boolean }> {
    const query = options?.deleteWorkspace ? "?delete_workspace=true" : ""
    return this.client.json("DELETE", `/api/sessions/${sessionId}${query}`)
  }

  listBackgroundTasks(sessionId: string, init?: RequestInit): Promise<BackgroundTask[]> {
    return this.client.jsonFromInit(`/api/sessions/${sessionId}/background-tasks`, init)
  }

  getBackgroundTask(
    sessionId: string,
    taskId: string,
    tail = 100,
    init?: RequestInit,
  ): Promise<BackgroundTask> {
    return this.client.jsonFromInit(`/api/sessions/${sessionId}/background-tasks/${taskId}?tail=${tail}`, init)
  }

  stopBackgroundTask(
    sessionId: string,
    taskId: string,
  ): Promise<BackgroundTaskStopResult> {
    return this.client.json("POST", `/api/sessions/${sessionId}/background-tasks/${taskId}/stop`)
  }


  probeSessionUrl(
    sessionId: string,
    url: string,
  ): Promise<{ reachable: boolean; requires_proxy: boolean }> {
    return this.client.json(
      "GET",
      `/api/sessions/${sessionId}/probe-url?url=${encodeURIComponent(url)}`,
    )
  }

  listDir(sessionId: string, dirPath: string, showHidden = false): Promise<FileEntry[]> {
    const query = showHidden ? "?show_hidden=true" : ""
    return this.client.json("GET", `/api/sessions/${sessionId}/ls/${encodeURIComponent(dirPath)}${query}`)
  }

  async countFiles(sessionId: string, dirPath = ""): Promise<number> {
    const entries = await this.listDir(sessionId, dirPath)
    let count = 0
    for (const entry of entries) {
      count += entry.is_dir ? await this.countFiles(sessionId, entry.path) : 1
    }
    return count
  }

  /** 在浏览器中下载一个会话文件。 */
  async downloadFile(sessionId: string, filePath: string, downloadName?: string): Promise<void> {
    if (typeof document === "undefined") {
      throw new Error("downloadFile 只能在浏览器中使用")
    }
    const response = await this.client.fetch(
      "GET",
      `/api/sessions/${encodeURIComponent(sessionId)}/files/${encodeURIComponent(filePath)}`,
    )
    const objectUrl = URL.createObjectURL(await response.blob())
    const anchor = document.createElement("a")
    anchor.href = objectUrl
    anchor.download = downloadName || filePath.split("/").pop() || "download"
    anchor.style.display = "none"
    document.body.appendChild(anchor)
    anchor.click()
    anchor.remove()
    globalThis.setTimeout(() => URL.revokeObjectURL(objectUrl), 1_000)
  }

  async uploadFiles(
    sessionId: string,
    dirPath: string,
    files: FileList | File[] | UploadFileEntry[],
    options: UploadFilesOptions = {},
  ): Promise<{
    uploaded: string[]
    failed: string[]
    results: Array<{ index: number; path?: string; error?: string }>
  }> {
    const formData = new FormData()
    const entries = Array.from(files).map((f) =>
      f instanceof File ? { file: f, name: f.name } : (f as { file: File; name: string }),
    )
    for (const entry of entries) {
      formData.append("files", entry.file, entry.name)
    }
    const relativePaths = entries.map((e) => e.file.webkitRelativePath || e.name)
    if (relativePaths.some((p) => p.includes("/"))) {
      formData.append("paths", JSON.stringify(relativePaths))
    }
    const response = await this.client.formData(
      "POST",
      `/api/sessions/${sessionId}/upload/${encodeURIComponent(dirPath)}`,
      formData,
      { expectOk: false, onUploadProgress: options.onProgress },
    )
    if (response.ok) return response.json()
    // A per-file size failure can share a 413 response with successful uploads.
    if (response.status === 413) {
      const batch = await response.clone().json().catch(() => null)
      if (Array.isArray(batch?.uploaded) && Array.isArray(batch.failed) && Array.isArray(batch.results)) {
        return batch
      }
    }
    const detail = response.status < 500 ? await extractErrorDetail(response) : "上传文件失败"
    throw new BladeApiError(response, detail)
  }

  /** 把应用自己的业务 CLI 安装到会话沙盒，并保留开发者声明的命令名。 */
  async attachAppCli(
    sessionId: string,
    definition: AppCliDefinition,
  ): Promise<AppCliAttachment> {
    let source: Blob
    if (definition.source instanceof Blob) {
      source = definition.source
    } else {
      const response = await globalThis.fetch(definition.source.toString())
      if (!response.ok) {
        throw new Error(`读取应用 CLI 失败：HTTP ${response.status}`)
      }
      source = await response.blob()
    }
    const filename =
      definition.filename ??
      (typeof File !== "undefined" && definition.source instanceof File
        ? definition.source.name
        : undefined) ??
      (definition.runtime === "python" ? "app-cli.py" : "app-cli")
    const form = new FormData()
    form.append("command", definition.command)
    form.append("runtime", definition.runtime)
    form.append("file", source, filename)
    const response = await this.client.formData(
      "POST",
      `/api/sessions/${sessionId}/app-cli`,
      form,
    )
    return response.json()
  }

  async deleteFile(sessionId: string, filePath: string): Promise<void> {
    await this.client.json("DELETE", `/api/sessions/${sessionId}/files/${encodeURIComponent(filePath)}`)
  }

  writeFile(sessionId: string, filePath: string, content: string): Promise<{ success: boolean }> {
    return this.client.json("PUT", `/api/sessions/${sessionId}/files/${encodeURIComponent(filePath)}`, {
      content,
    })
  }

  renameFile(sessionId: string, filePath: string, newName: string): Promise<{ path: string }> {
    return this.client.json("POST", `/api/sessions/${sessionId}/files/${encodeURIComponent(filePath)}/rename`, {
      new_name: newName,
    })
  }

  copyFile(sessionId: string, filePath: string): Promise<{ path: string }> {
    return this.client.json("POST", `/api/sessions/${sessionId}/files/${encodeURIComponent(filePath)}/copy`)
  }

  shareFile(
    sessionId: string,
    sourcePath: string,
    linkName?: string,
    shareFolder?: string,
  ): Promise<{ path: string; target: string }> {
    return this.client.json("POST", `/api/sessions/${sessionId}/share-file`, {
      source_path: sourcePath,
      link_name: linkName ?? "",
      share_folder: shareFolder ?? "",
    })
  }

  getDownloadDirUrl(sessionId: string, dirPath: string): string {
    return this.client.buildAuthedUrl(`/api/sessions/${sessionId}/download-dir/${encodeURIComponent(dirPath)}`)
  }

  async exportSession(sessionId: string): Promise<void> {
    await this.getSession(sessionId)
    const a = document.createElement("a")
    a.href = this.client.buildAuthedUrl(`/api/sessions/${sessionId}/export`)
    a.download = `${sessionId}.zip`
    document.body.appendChild(a)
    a.click()
    a.remove()
  }

  async previewImport(file: File): Promise<ImportPreview> {
    const form = new FormData()
    form.append("file", file)
    const res = await this.client.formData("POST", "/api/sessions/preview-import", form)
    return res.json()
  }

  async importSession(
    file: File,
    name?: string,
    solutionOverride?: string | null | ImportSessionOptions,
  ): Promise<{ session_id: string }> {
    const form = new FormData()
    form.append("file", file)
    if (name) form.append("name", name)
    if (typeof solutionOverride === "string") {
      if (solutionOverride) form.append("solution_id", solutionOverride)
    } else if (solutionOverride) {
      if (solutionOverride.solution_ref) {
        form.append("solution_ref", JSON.stringify(solutionOverride.solution_ref))
      }
      if (solutionOverride.solution_snapshot_session_id) {
        form.append(
          "solution_snapshot_session_id",
          solutionOverride.solution_snapshot_session_id,
        )
      }
    }
    const res = await this.client.formData("POST", "/api/sessions/import", form)
    return res.json()
  }

  async importReplay(
    file: File,
    options: { mode: ReplayMode; preset?: ReplayPreset; name?: string },
  ): Promise<{ session_id: string }> {
    const form = new FormData()
    form.append("file", file)
    form.append("mode", options.mode)
    if (options.name) form.append("name", options.name)
    if (options.preset) form.append("preset", options.preset)
    const res = await this.client.formData("POST", "/api/sessions/replay/import", form)
    return res.json()
  }
}

function isSessionDefinition(request: CreateSessionRequest | SessionDefinition): request is SessionDefinition {
  return "solution" in request || "skills" in request || "config" in request
}

function validateDefinition(definition: SessionDefinition): void {
  if (definition.solution) {
    if ("id" in definition.solution) {
      if (!definition.solution.id.trim()) {
        throw new SessionSetupError("Solution id 不能为空", "solution")
      }
    } else {
      validateTextFiles(definition.solution.files, "solution", "Solution")
      if (!definition.solution.files.some((file) => file.path === "solution.yaml")) {
        throw new SessionSetupError("Solution 缺少根目录 solution.yaml", "solution")
      }
    }
  }
  for (const skill of definition.skills ?? []) validateSkill(skill)
}

function validateSkill(skill: SkillDefinition): void {
  if (!/^[a-z0-9-]+\/[a-z0-9-]+$/.test(skill.name)) {
    throw new SessionSetupError(`Skill name "${skill.name}" 必须是小写的 组织/名称`, "skill")
  }
  validateTextFiles(skill.files, "skill", `Skill "${skill.name}"`)
  if (!skill.files.some((file) => file.path === "SKILL.md")) {
    throw new SessionSetupError(`Skill "${skill.name}" 缺少根目录 SKILL.md`, "skill")
  }
}

function validateTextFiles(
  files: Array<{ path: string; content: string }>,
  stage: ConstructorParameters<typeof SessionSetupError>[1],
  label: string,
): void {
  if (files.length === 0) throw new SessionSetupError(`${label} files 不能为空`, stage)
  const paths = new Set<string>()
  for (const file of files) {
    const path = file.path
    if (
      !path
      || path !== path.trim()
      || path.startsWith("/")
      || path.includes("\\")
      || path.split("/").some((part) => !part || part === "." || part === "..")
      || /^[a-zA-Z]:/.test(path)
    ) {
      throw new SessionSetupError(`${label} 文件路径不安全："${path}"`, stage)
    }
    if (paths.has(path)) {
      throw new SessionSetupError(`${label} 文件路径重复："${path}"`, stage)
    }
    paths.add(path)
  }
}

function setupError(
  stage: ConstructorParameters<typeof SessionSetupError>[1],
  message: string,
  cause: unknown,
  sessionId?: string,
): SessionSetupError {
  const detail = cause instanceof Error ? cause.message : String(cause)
  return new SessionSetupError(`${message}：${detail}`, stage, sessionId, { cause })
}

function profileToCreateSessionRequest(profile: SessionProfile): CreateSessionRequest {
  const solution = profile.solution
  return {
    solution_id: solution?.kind === "existing" ? solution.solutionId : undefined,
    session_solution_asset_id: solution?.kind === "prepared" ? solution.assetId : undefined,
    biz_role_id: solution?.bizRoleId ?? null,
    model: profile.model ?? null,
    compaction_ratio: profile.compactionRatio ?? null,
    compaction_preference: profile.compactionPreference ?? "default",
    enable_thinking: profile.enableThinking ?? null,
    memory_enabled: profile.memoryEnabled ?? null,
    disable_tools: profile.disableTools ?? null,
    env: profile.env,
  }
}


export interface SessionRunResult<T = unknown> {
  kind: "run_end"
  run_id: string
  status: "completed" | "failed" | "interrupted" | "waiting_for_input"
  output?: string
  error?: string
  structured_result?: T
  pre_llm_rejected?: true
}

export type SessionRequestEvidence =
  | { requestId: string; status: "consumed"; executionId: string; pre_llm_rejected?: true }
  | { requestId: string; status: "not_found"; executionId?: never }
  | { requestId: string; status: "unknown"; reason: "request_identity_incomplete_or_conflicting"; executionId?: never }
