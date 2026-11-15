export function isLocalConnectorName(name: string): boolean {
 return name.startsWith("connector.personal.") || name.startsWith("connector.builtin.")
}

import type { BladeClient } from "../blade-client"
import { BrowserDisabledError, getBrowserCapability } from "../browser-capability"
import type { SessionPluginConfigState, SessionPluginConfigUpdate } from "./sessions"

export interface ConnectorConnection {
  status: "disconnected" | "connected" | "auth_required"
  revision: number
  account_label: string
  verified_at: string
}

export interface AccountConnector {
  /** Package image as a data URL; absent when the package has no valid icon. */
  icon?: string | null
  available?: boolean
	 authorization?: { type: "browser" | "device" | "managed"; url: string } | null
  name: string
  display_name: string
  operations: number
  connection: ConnectorConnection
  description: string
  source: "personal" | "builtin"
  active: boolean
}

export interface ConnectorDraft {
  display_name: string
  description: string
  url?: string
  bearer_token?: string
}

export interface ConnectorConnectionView {
  url?: string | null
  description?: string

  display_name?: string
	 authorization?: { type: "browser" | "device" | "managed"; url: string } | null
  name: string
  config: SessionPluginConfigState
  connection: ConnectorConnection
}

/** Platform approval classification with a verifiable source; unknown is not exemption. */
export type ConnectorApprovalStatus = "exempt" | "review_required" | "unknown"

export interface ConnectorDomain {
  id: string
  name: string
  description?: string
}

/** SW reports each capability independently; BA controls only its local binding. */
export interface ConnectorCapability {
  category?: string
  category_name?: string
  tool_name?: string
  /** The local selection key; operation id may instead be its MCP tool name. */
  capability_id?: string
  approval?: ConnectorApprovalStatus
  approval_evidence?: string
  effect?: string
  /** SW implements this operation; current permission availability is reported by status. */
  executable?: boolean
  id: string
  name: string
  identity: "bot" | "user"
  status: "available" | "not_selected" | "permission_required" | "user_auth_required" | "app_required" | "unsupported" | "unknown" | "temporarily_unavailable"
  scopes: string[]
  /** Alternative grants accepted by SW for this capability. */
  scope_alternatives?: string[]
  /** Grants that remain required alongside the resolved alternative. */
  required_scopes?: string[]
  description: string
  limitations: string[]
  default?: boolean
  reason?: string
  next_action?: string
  actor?: string
  evidence?: string
  verified_at?: number
}

export interface ConnectorPermission {
  /** Application activation and personal consent are independent. */
  app_status?: "granted" | "missing" | "unknown"
  user_status?: "granted" | "not_granted" | "unknown"
  category_name?: string
  template?: boolean
  scope: string
  name: string
  identity: "bot" | "user"
  description?: string
  approval?: string
  approval_status?: ConnectorApprovalStatus
  approval_evidence?: string
  status?: string
  evidence?: string
}

export interface ConnectorAuthorizationFailure {
  code: string
  message: string
  retryable: boolean
  next_action?: string
  platform_code?: string
  platform_request_id?: string
  trace_id: string
}

export interface ConnectorAuthorizationStep {
  action?: string
  id: string
  state: string
  message: string
  capabilities?: string[]
  /** Unix milliseconds. */
  at: number
}

export interface ConnectorAuthorization {
  /** Feishu verified owner identity from the current office connection; absent means unknown. */
  owner_open_id?: string
  provider?: "feishu" | "qq-mail" | "netease-mail"
  /** Public identity from SW; never a credential or execution authority. */
  push_identity?: { platform: "feishu" | "email"; connection_id: string; app_id?: string }
  reference_scope?: { connection_id: string; app_id?: string }
  authorization_result?: {status:"waiting"|"complete"|"partial"|"incomplete";mode:"automatic"|"manual";capabilities:string[];missing_permissions:{scope:string;identity:"bot"|"user";status:string}[];next_action:string;manual_url?:string}
  permission_template?: { id: string; name: string; source: string }
  catalog_revision?: string
  domains?: ConnectorDomain[]
  operations?: ConnectorCapability[]
  current_step?: ConnectorAuthorizationStep
  /** The old binding is gone; the initial capability directory can be retried. */
  catalog_unavailable?: boolean
  connected?: boolean
  /** Local BA binding. Disabling it leaves the SW account and PA subscription intact. */
  enabled?: boolean
  /** A new binding is waiting for its first finish; explicit disablement clears this intent. */
  activation_pending?: boolean
  connection_id?: string
  revision?: number
  phase: "disconnected" | "authorization_required" | "connected" | "app" | "app_ready" | "permissions" | "user" | "expired" | "ready"
  authorization_url?: string
  /** Unix seconds. */
  expires_at?: number
  app_id?: string
  label?: string
  user_authorized: boolean
  delivery_bound: boolean
  subscription_state?: "not_bound" | "enabled" | "paused" | "missing"
  capabilities?: ConnectorCapability[]
  permissions?: ConnectorPermission[]
  selected_capabilities?: string[]
  steps?: ConnectorAuthorizationStep[]
  attempt_id?: string
  trace_id?: string
  error?: ConnectorAuthorizationFailure
}

export interface ConnectorAuthorizationOptions {
  /** 仅 credentials 动作使用；只透传给邮箱服务，不进入连接状态。 */
  email?: string
  authorization_code?: string
  /** Bind an authorization step to the expected connection; required for remove. Never MCP authority. */
  expected_connection_id?: string
  capabilities?: string[]
  attempt_id?: string
  /** BA 在 finish 或 credentials 时应用；false 保留停用状态。 */
  enable?: boolean
}

export interface ConnectorAuthorizationPlan {
  recovery_requirements?: Array<{ connection_id: string; app_id: string; capabilities: string[]; identity: "bot" | "user"; mode: "automatic" | "manual" | "enable"; required_scopes: string[]; scopes: string[]; next_action: string; manual_url?: string }>
  capabilities: ConnectorCapability[]
  requested_scopes: string[]
  blocked_capabilities: string[]
  permissions_url?: string
  ready_capabilities?: string[]
  user_authorization_capabilities?: string[]
  admin_review_capabilities?: string[]
  unknown_capabilities?: string[]
  unsupported_capabilities?: string[]
}

export interface ConnectorAuditEvent {
  type?: string
  at_ms?: number
  platform_code?: string
  platform_request_id?: string
  id?: string | number
  trace_id?: string
  action?: string
  capability?: string
  outcome?: string
  code?: string
  message?: string
  at?: number
  [key: string]: unknown
}

export interface ConnectorRuntimeDiagnostics {
  account_id: string
  /** Last recorded channel event; it is not an independent live health check. */
  channel_state: string
  last_event_at_ms: number
  channel_events: Array<{ trace_id: string; at_ms: number; type: string }>
  deliveries: Array<{ delivery_id: string; status: string; attempt: number; next_at_ms: number; created_at_ms: number }>
  delivery_attempts: Array<{ id: string | number; delivery_id: string; attempt: number; started_at_ms: number; finished_at_ms: number; status: string }>
}

export interface ConnectorDiagnostics {
  connection: ConnectorAuthorization
  audit_events: ConnectorAuditEvent[]
  runtime?: ConnectorRuntimeDiagnostics | {
    /** Mailbox polling records use a different contract from Feishu channel events. */
    last_sync_at_ms: number
    next_retry_at_ms: number
    consecutive_failures: number
  }
}

export type ConnectorAuthorizationAction = "authorize" | "credentials" | "permissions" | "pause" | "resume" | "app" | "user" | "poll" | "finish" | "bind" | "cancel" | "check" | "remove"

export interface ConnectorArtifact {
  artifact_id: string
  name: string
  size: number
  sha256: string
  content_type: string
  expires_at?: number
  reference_scope: { connection_id: string; app_id?: string }
  /** Authenticated same-origin path; use downloadFile rather than a public URL. */
  download_path: string
}

/** SW owns the available presets and deadlines; a deadline does not confirm delivery. */
export interface ConnectorPushSettings {
  connection_id: string
  items: ConnectorPushSetting[]
  /** Feishu bot messages only. Saved preference; SW reacts as the bot before forwarding. */
  ack_reaction?: boolean
  /** Read-only bot reaction capability; false does not prevent saving the preference. */
  ack_reaction_available?: boolean
}
/** Unavailable is a normal deployment/binding capability result, not a service failure. */
export type ConnectorPushSettingsResult =
  | (ConnectorPushSettings & { available: true })
  | { available: false; reason: string }

export interface ConnectorPushSetting {
  id: string
  description: string
  default: string
  value: string
  options: { value: string; label: string; interval_seconds?: number }[]
  next_push_at: number | null
}
export type ConnectorRuleValue = "allow" | "off"
export interface ConnectorRuleGroup {
 id: string
 label: string
 description: string
 default: ConnectorRuleValue
 current: ConnectorRuleValue
 tools: string[]
 tool_details: Array<{name: string; label: string}>
 category?: string
 category_name?: string
 authorization?: "authorized" | "required" | "unknown"
}
export interface ConnectorRules {groups: ConnectorRuleGroup[]}

export interface ConnectorQuestionnaire {
  questions: Array<{ id: string; title: string; topic?: string; setting?: string; default: string;
    options: Array<{ value: string; label: string; rule?: string; setting_value?: string | boolean; text?: boolean }> }>;
}

export class ConnectorsResource {
  constructor(private client: BladeClient) {}

  rules(name: string): Promise<ConnectorRules> {
    return this.client.json("GET", `/api/connectors/${encodeURIComponent(name)}/rules`)
  }

  updateRules(name: string, set: Record<string, ConnectorRuleValue>): Promise<ConnectorRules> {
    return this.client.json("PUT", `/api/connectors/${encodeURIComponent(name)}/rules`, {set})
  }

  guide(name: string, init?: RequestInit): Promise<{description: string; content: string; questionnaire?: ConnectorQuestionnaire}> {
    return this.client.jsonFromInit(`/api/connectors/${encodeURIComponent(name)}/guide`, init)
  }

  /** Stage an explicit attachment in the current user's SW connection. Reuse requestId on retry. */
  async uploadFile(name: string, file: Blob, fileName: string, requestId: string): Promise<ConnectorArtifact> {
    const form = new FormData()
    form.append("file", file, fileName)
    form.append("request_id", requestId)
    const response = await this.client.formData("POST", `/api/connectors/${encodeURIComponent(name)}/files`, form)
    return response.json()
  }

  /** Fetch a private artifact through BA authentication; no SW PAT or public URL is exposed. */
  downloadFile(name: string, artifactId: string): Promise<Blob> {
    return this.client.blob("GET", `/api/connectors/${encodeURIComponent(name)}/files/${encodeURIComponent(artifactId)}`)
  }

  pushSettings(name: string, init?: RequestInit): Promise<ConnectorPushSettingsResult> {
    return this.client.jsonFromInit(`/api/connectors/${encodeURIComponent(name)}/push-settings`, { ...init, method: "GET" })
  }

  setPushSettings(name: string, changes: Record<string, string | boolean>, init?: RequestInit & { expectedConnectionId?: string }): Promise<ConnectorPushSettingsResult> {
    const query = init?.expectedConnectionId ? `?expected_connection_id=${encodeURIComponent(init.expectedConnectionId)}` : ""
    return this.client.jsonFromInit(`/api/connectors/${encodeURIComponent(name)}/push-settings${query}`, {
      ...init, method: "PUT", body: JSON.stringify(changes),
    })
  }

  authorization(name: string, init?: RequestInit): Promise<ConnectorAuthorization> {
    return this.client.jsonFromInit(`/api/connectors/${encodeURIComponent(name)}/authorization`, init)
  }

  authorize(name: string, action: ConnectorAuthorizationAction, pushUrl?: string, options?: ConnectorAuthorizationOptions): Promise<ConnectorAuthorization> {
    return this.client.json("POST", `/api/connectors/${encodeURIComponent(name)}/authorization`, {
      action, ...options, ...(pushUrl ? { push_url: pushUrl } : {}),
    })
  }

  authorizationPlan(name: string, capabilities: string[]): Promise<ConnectorAuthorizationPlan> {
    return this.client.json("POST", `/api/connectors/${encodeURIComponent(name)}/authorization`, { action: "plan", capabilities })
  }

  diagnostics(name: string, init?: RequestInit): Promise<ConnectorDiagnostics> {
    return this.client.jsonFromInit(`/api/connectors/${encodeURIComponent(name)}/diagnostics`, init)
  }

  create(draft: ConnectorDraft & { url: string }): Promise<{ name: string }> {
    return this.client.json("POST", "/api/connectors", draft)
  }

  update(name: string, draft: ConnectorDraft): Promise<{ name: string }> {
    return this.client.json("PATCH", `/api/connectors/${encodeURIComponent(name)}`, draft)
  }

  delete(name: string): Promise<{ name: string }> {
    return this.client.json("DELETE", `/api/connectors/${encodeURIComponent(name)}`)
  }

  /** Create a generation conversation and send its visible Skill request.
   * Hosts use onCreated only to register caches and navigate before sending. */
  async startGeneration({ connector, onCreated, initiator = "sdk" }: {
    connector?: Pick<AccountConnector, "name" | "display_name">
    onCreated?: (created: { session_id: string; intent: string }) => void | Promise<void>
    initiator?: "ui" | "sdk"
  } = {}): Promise<{ session_id: string; sent: boolean }> {
    const intent = connector ? "修改连接器" : "创建连接器"
    const request = connector ? "修改选定的连接器" : "创建连接器"
    const { session_id } = await this.client.sessions.createSessionWithRequest({ intent, solution_id: "connector_generate", initiator })
    await onCreated?.({ session_id, intent })
    const session = await this.client.sessions.connect(session_id)
    try {
      const sent = await session.send(`请使用连接器生成器，帮我${request}。先确认我希望连接的系统和需要的功能，再按技能引导我完成。`, {
        mode: "executing", refs: [{ provider: "skill", id: "generate-connector", label: "连接器生成器" }],
        ...(connector ? { contextAttachments: [{
          id: "connector-generation-target", label: "选定的连接器",
          content: JSON.stringify({ name: connector.name, display_name: connector.display_name }),
          update_format: "snapshot" as const,
        }] } : {}),
      })
      return { session_id, sent: sent.status === "accepted" }
    } finally { session.dispose() }
  }

  list(init?: RequestInit): Promise<{ connectors: AccountConnector[] }> {
    return this.client.jsonFromInit("/api/connectors", init)
  }

  listForSession(sessionId: string, init?: RequestInit): Promise<{ connectors: AccountConnector[] }> {
    return this.client.jsonFromInit(`/api/connectors?session_id=${encodeURIComponent(sessionId)}`, init)
  }

  read(name: string, init?: RequestInit): Promise<ConnectorConnectionView> {
    return this.client.jsonFromInit(`/api/connectors/${encodeURIComponent(name)}/connection`, init)
  }

  connect(name: string, update: SessionPluginConfigUpdate & { session_id?: string }, init?: RequestInit): Promise<ConnectorConnectionView> {
    return this.client.jsonFromInit(`/api/connectors/${encodeURIComponent(name)}/connection`, {
      method: "PUT", body: JSON.stringify(update), ...init,
    })
  }

  browserAuthorizationUrl(name: string): string {
    return new URL(`connector-auth/${encodeURIComponent(name)}`, `${this.client.options.baseUrl.replace(/\/$/, "")}/`).toString()
  }

  /** One-use, one-minute identity handoff to this client's trusted Blade origin.
   * Tokens travel only through a source/origin-bound message, never a URL/storage. */
  bindBrowserAuthorizationFrame(frame: HTMLIFrameElement, name: string): () => void {
    const nonce = Array.from(crypto.getRandomValues(new Uint8Array(32)), (value) => value.toString(16).padStart(2, "0")).join("")
    const url = new URL(this.browserAuthorizationUrl(name), window.location.href)
    url.searchParams.set("embedded", "1")
    url.searchParams.set("handoff", nonce)
    url.searchParams.set("parent_origin", window.location.origin)
    const receive = (event: MessageEvent) => {
      if (event.origin !== url.origin || event.source !== frame.contentWindow || event.data?.type !== "blade:connector-auth-ready" || event.data?.nonce !== nonce) return
      cleanup()
      frame.contentWindow?.postMessage({ type: "blade:connector-auth-identity", nonce, token: this.client.token }, url.origin)
    }
    const timeout = window.setTimeout(() => cleanup(), 60_000)
    const cleanup = () => { window.clearTimeout(timeout); window.removeEventListener("message", receive) }
    window.addEventListener("message", receive)
    frame.src = url.toString()
    return cleanup
  }

  async startBrowserAuthorization(name: string, sessionId?: string): Promise<{ session_id: string; view: ConnectorConnectionView }> {
    const view = await this.read(name)
    if (view.authorization?.type !== "browser") throw new Error("该连接器没有网页登录入口")
    const id = sessionId ?? (await this.client.sessions.createSessionWithRequest({
      intent: `连接 ${view.display_name || "业务系统"}`, memory_enabled: false,
    })).session_id
    // Existing browser endpoints enforce ownership for both fresh and reused sessions.
    const capability = await getBrowserCapability(this.client, id)
    if (!capability.enabled) throw new BrowserDisabledError(capability.source)
    await this.client.json("POST", `/api/sessions/${encodeURIComponent(id)}/browser/wake`, {})
    const tabs = await this.client.json<{ data?: Array<{ url: string }> }>("GET", `/api/sessions/${encodeURIComponent(id)}/browser/tabs`)
    const hasBusinessTab = tabs.data?.some(({ url }) => url && url !== "about:blank" && !/^http:\/\/(?:127\.0\.0\.1|localhost):9223\/home(?:[/?#]|$)/.test(url))
    if (!sessionId || !hasBusinessTab) await this.client.json("POST", `/api/sessions/${encodeURIComponent(id)}/browser/tabs`, { url: view.authorization.url })
    return { session_id: id, view }
  }

  verify(name: string): Promise<ConnectorConnectionView> {
    return this.client.json("POST", `/api/connectors/${encodeURIComponent(name)}/connection:verify`)
  }

  disconnect(name: string): Promise<ConnectorConnectionView> {
    return this.client.json("DELETE", `/api/connectors/${encodeURIComponent(name)}/connection`)
  }
}
