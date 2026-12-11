# @blade-hq/agent-client 公共 API 报告

> 本文件由 `scripts/public-api-report.mjs` 生成，请勿手改。
> 公共面变更时重新生成本报告，并同步更新 README 对应章节——CI 会校验两者。

共 273 个公开声明。

## `AccountComputer` (interface)

```ts
arch: string | null | undefined
blade_home: string | null | undefined
created_at: string
daemon_version: string | null | undefined
hostname: string | null | undefined
id: string
label: string
last_seen_at: string | null | undefined
online: boolean
os: string | null | undefined
workspace: string | null | undefined
```

## `AccountConnector` (interface)

```ts
active: boolean
authorization: { type: "browser" | "device" | "managed"; url: string; } | null | undefined
available: boolean | undefined
connection: ConnectorConnection
description: string
display_name: string
icon: string | null | undefined
name: string
operations: number
source: "personal" | "builtin"
```

## `ActionOrigin` (interface)

```ts
id: string
kind: "owner" | "external"
material: string | undefined
places: ActionPlace[] | undefined
```

## `ActionPlace` (interface)

```ts
app: string | undefined
connection: string
connector: string
conversation: string
conversation_name: string | undefined
conversation_type: "p2p" | "group" | "unknown" | undefined
message: string | undefined
sender: string | undefined
sender_name: string | undefined
thread: string | undefined
```

## `ActiveCompactionState` (interface)

```ts
archived_count: number | null | undefined
archived_files: ArchivedFileInfo[] | null | undefined
archived_tool_calls: ArchivedToolCallInfo[] | null | undefined
compaction_id: string
failure_reason: string | null | undefined
fallback_applied: boolean | null | undefined
saved_ratio: number | null | undefined
status: "streaming" | "completed" | "paused" | "failed" | "interrupted"
summary_full: string | null | undefined
summary_preview: string | null | undefined
tokens_after: number | null | undefined
tokens_before: number | null | undefined
trigger: "auto" | "manual" | "forced_retry" | null | undefined
turn_id: string
```

## `AdminSkinSummary` (interface)

```ts
hidden: string[]
hidden_groups: SkinHiddenGroup[]
in_use: number
name: string
preview: string
source: "builtin" | "style"
summary: string
title: string
version: string
```

## `AgentLoopInfo` (interface)

```ts
description: string
status: "running" | "done" | "error" | "cancelled" | "awaiting_answer"
toolCallId: string
workflowRunId: string | undefined
```

## `AgentSession` (class)

```ts
approvePlan: (draft: PlanDocument) => Promise<DeliveryReceipt>
attach: (label: string, data: unknown) => void
attachApp: (options: AttachAppOptions) => Promise<AppCliAttachment | null>
cancelPendingLocate: () => void
cancelQueuedMessage: (itemId: string, expectedVersion?: number) => Promise<QueueOperationResult>
compact: () => Promise<Record<string, unknown>>
countFiles: (dirPath?: string) => Promise<number>
deliverQueuedMessage: (itemId: string, expectedVersion: number) => Promise<QueueOperationResult>
dispose: () => void
downloadFile: (filePath: string, downloadName?: string) => Promise<void>
exitReplay: () => Promise<void>
getDelivery: (requestId: string) => Promise<DeliveryReceipt>
getState: () => SessionState
hasOlderHistory: boolean
insertText: (text: string) => void
isDisposed: boolean
isStatic: boolean
listDir: (dirPath?: string) => Promise<FileEntry[]>
loadOlderHistory: (options?: { beforeCommit?: () => void; }) => Promise<void>
loadTurnIndex: () => Promise<SessionTurnIndexItem[]>
locateEntry: (entryId: string) => Promise<boolean>
off: <K extends keyof AgentSessionEvents>(name: K, handler: (event: AgentSessionEvents[K]) => void) => void
on: <K extends keyof AgentSessionEvents>(name: K, handler: (event: AgentSessionEvents[K]) => void) => () => void
onCommand: (action: string, handler: CommandHandler) => () => void
refreshQueue: () => Promise<QueueOperationResult>
refreshRunningState: () => Promise<void>
reloadHistory: () => Promise<boolean>
reorderQueuedMessages: (expectedRevision: number, orderedIds: string[]) => Promise<QueueOperationResult>
resolveReplayToolFailure: (action: ReplayToolAction) => Promise<void>
resumeQueue: () => Promise<QueueOperationResult>
selectModel: (model: string) => Promise<boolean>
send: (content: MessageContent, options?: SendOptions) => Promise<DeliveryReceipt>
sessionId: string
setReplaySettings: (settings: ReplaySettings) => Promise<void>
setReplaySpeed: (speed: ReplaySpeed) => Promise<void>
stop: (executionId?: string) => Promise<Record<string, unknown>>
subscribe: (listener: () => void) => () => void
updateQueuedMessage: (itemId: string, expectedVersion: number, content: string) => Promise<QueueOperationResult>
```

## `AgentSessionError` (class)

```ts
cause: unknown
code: string | undefined
message: string
name: "AgentSessionError"
stack: string | undefined
```

## `AgentSessionEventName` (type)

```ts
export type AgentSessionEventName = keyof AgentSessionEvents
```

## `AgentSessionEvents` (interface)

```ts
artifact: { filePath: string; contentType: string; title: string; content: string; oldString?: string; newString?: string; kind: "created" | "updated"; }
attachRequested: { label: string; content: string; }
backgroundTask: { id: string; command: string; description?: string; status: "starting" | "running" | "cancelling" | "succeeded" | "failed" | "cancelled" | "lost"; failureReason?: string | null; exitCode?: number | null; elapsedSeconds: number; output?: string; }
chatEnd: { status: string; }
command: { action: string; payload: unknown; toolCallId?: string; }
error: { message: string; code?: string; }
insertTextRequested: { text: string; }
message: { message: ChatMessage; turn: TurnProjection; }
modeChange: { mode: "planning" | "executing"; }
notification: { type: string; title: string; detail?: string; status: "info" | "running" | "done" | "error"; loopId?: string; metadata?: Record<string, unknown>; }
replayMismatch: { actualMessage?: string; expectedMessage?: string; respond: (decision: "keep_replay" | "continue_replay") => void; }
rewind: { checkpointId: string; }
sandboxOom: { toolCallId: string; }
sessionUpdated: { workspacePath?: string; chatGroupId?: string | null; intent?: string; status?: SessionStatus; model?: string | null; replayState?: Record<string, unknown> | null; }
taskListUpdated: { tasks: unknown[]; }
toolCall: { toolCall: ToolCallInfo; turn: TurnProjection; }
toolPreview: { sourcePath?: string; toolCallId: string; type: "resource-html" | "resource-uri" | "resource-file"; content: string; title: string; mcpApp?: McpAppData; }
toolResult: { toolCall: ToolCallInfo; turn: TurnProjection; source: "live" | "bootstrap_replay" | "reconnect_replay"; }
turnUpdated: { turn: TurnProjection; source: "live" | "bootstrap_replay" | "reconnect_replay"; }
workspaceChanged: { filePath?: string; paths?: string[]; workspacePath?: string; }
```

## `AppCliAttachment` (interface)

```ts
command: string
digest: string
runtime: "python" | "executable"
```

## `AppCliDefinition` (interface)

```ts
command: string
filename: string | undefined
runtime: "python" | "executable"
source: string | Blob | URL
```

## `ApprovePlanInput` (interface)

```ts
expected_branch_tip: string
plan_id: string
revision: number
```

## `AskUserAnswerData` (interface)

```ts
custom: Record<number, string>
note: string | undefined
selections: Record<number, number[]>
```

## `AskUserQuestionData` (interface)

```ts
questions: AskUserQuestionItem[]
source_loop: { loop_name: string; description: string; } | null | undefined
```

## `AskUserQuestionItem` (interface)

```ts
multiSelect: boolean | undefined
options: AskUserQuestionOption[]
question: string
```

## `AskUserQuestionOption` (interface)

```ts
description: string
label: string
```

## `AttachAppOptions` (interface)

```ts
cli: AppCliDefinition | undefined
getContext: () => Record<string, unknown> | Promise<Record<string, unknown>>
```

## `attachPackPageBridge` (function)

```ts
attachPackPageBridge: (options: { client: BladeClient; frame: Window; pack: string; collections: readonly string[]; permissions?: readonly PackPermission[]; permissionCatalog?: readonly PackPermission[]; openSession: (sessionId: string) => void; sessions?: PackPageSessions; sessionEvents?: PackPageSessionEvents; openPage?: (target: string) => boolean; host?: Window; }) => () => void
```

## `AuthResource` (class)

```ts
createSubaccount: (name: string, requestId: string) => Promise<Subaccount>
exchangeCode: (params: ExchangeCodeParams) => Promise<ExchangeCodeResult>
getMe: (options?: { signal?: AbortSignal; }) => Promise<UserInfo>
getProviders: () => Promise<ProvidersResponse>
login: (options?: LoginOptions) => Promise<LoginResult>
logout: () => Promise<{ logout_url: string; }>
logoutToken: () => void
subaccountCredential: (id: string) => Promise<{ account: Subaccount; access_token: string; }>
subaccounts: () => Promise<{ items: Subaccount[]; }>
```

## `BladeApiError` (class)

```ts
cause: unknown
message: string
name: string
response: Response
stack: string | undefined
status: number
statusText: string
```

## `BladeApplicationClient` (class)

```ts
connectionCount: number
dispose: () => void
forUser: (userId: string, options: Omit<BladeClientOptions, "baseUrl" | "applicationTransport" | "anonymousSessionId">) => BladeClient
```

## `BladeChatMountRenderers` (interface)

```ts
assistantText: MountRenderer<{ message: ChatMessage; streaming: boolean; compact: boolean; sessionId?: string; }> | undefined
toolCall: MountRenderer<{ toolCall: ToolCallInfo; sessionId?: string; }> | undefined
userMessage: MountRenderer<{ message: ChatMessage; }> | undefined
```

## `BladeClient` (class)

```ts
actionOrigins: ActionOriginsResource
admin: { readonly unit: UnitResource; readonly styles: UnitStylesResource; readonly miniapps: UnitMiniappsResource; }
auth: AuthResource
blob: (method: HttpMethod, path: string) => Promise<Blob>
buildAuthedUrl: (path: string) => string
capabilities: CapabilitiesResource
chatGroups: ChatGroupsResource
computers: ComputersResource
connectors: ConnectorsResource
connectToolProvider: (options: ToolProviderOptions) => ToolProvider
feishuBots: FeishuBotsResource
fetch: (method: HttpMethod, path: string, init?: BladeFetchInit, isRetry?: boolean) => Promise<Response>
forAnonymousSession: (sessionId: string) => BladeClient
formData: (method: HttpMethod, path: string, form: FormData, options?: { expectOk?: boolean; onUploadProgress?: (progress: UploadProgress) => void; }) => Promise<Response>
hasToken: () => boolean
headless: HeadlessResource
hub: SessionHub
json: <T>(method: HttpMethod, path: string, body?: unknown) => Promise<T>
jsonFromInit: <T>(path: string, init?: RequestInit) => Promise<T>
llm: LlmResource
login: (options?: LoginOptions) => Promise<LoginResult>
logoutToken: () => void
models: ModelsResource
onSocketReplaced: (listener: () => void) => () => void
options: BladeClientOptions
packs: PacksResource
phones: PhonesResource
plugins: PluginsResource
profile: ProfileResource
requestCommand: (event: string, payload: Record<string, unknown>, timeoutMs: number) => Promise<Record<string, unknown>>
responseFromInit: (path: string, init?: RequestInit) => Promise<Response>
sandbox: SandboxResource
sessions: SessionsResource
setBaseUrl: (baseUrl: string) => void
setToken: (token: string | null) => void
siteVisits: SiteVisitsResource
socket: () => TypedSocket
styles: StylesResource
text: (method: HttpMethod, path: string) => Promise<string>
textFromInit: (path: string, init?: RequestInit) => Promise<string>
token: string | null
```

## `BladeClientOptions` (interface)

```ts
anonymousSessionId: string | undefined
applicationTransport: ApplicationUserTransport | undefined
baseUrl: string
browserSession: BrowserSessionOptions | undefined
commandTransport: ((event: string, payload: Record<string, unknown>, send: () => Promise<Record<string, unknown>>, scope?: { anonymousSessionId: string; }) => Promise<Record<string, unknown>>) | undefined
fetchImpl: typeof fetch | undefined
onRefreshSuccess: (() => void | Promise<void>) | undefined
socketToken: string | (() => string | null | undefined) | undefined
token: string | (() => string | null | undefined) | undefined
tokenStorage: TokenStorageMode | undefined
```

## `BROWSER_DISABLED_CODE` (const)

```ts
BROWSER_DISABLED_CODE: "BROWSER_DISABLED"
```

## `BrowserCapability` (interface)

```ts
enabled: boolean
reason: string
revision: string
source: string
```

## `BrowserDisabledError` (class)

```ts
cause: unknown
code: "BROWSER_DISABLED"
message: string
name: string
retryable: false
source: string
stack: string | undefined
```

## `CapabilitiesResource` (class)

```ts
get: (options?: { signal?: AbortSignal; }) => Promise<CapabilitySnapshot>
```

## `CapabilitySnapshot` (interface)

```ts
capabilities: string[]
expires_at: string
status: "unknown" | "known"
```

## `ChatCompletion` (interface)

```ts
choices: { index: number; finish_reason: string; message: { role: "assistant"; content: string | null; tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string; }; }[]; }; }[]
created: number
id: string
model: string
object: "chat.completion"
usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number; } | undefined
```

## `ChatCompletionRequest` (interface)

```ts
messages: { [key: string]: unknown; role: string; content?: unknown; }[]
model: string
stream: false | undefined
tool_choice: "auto" | "required" | "none" | { type: "function"; function: { name: string; }; } | undefined
tools: { type: "function"; function: { name: string; description?: string; parameters: Record<string, unknown>; }; }[] | undefined
```

## `chatErrorForDisplay` (function)

```ts
chatErrorForDisplay: (message: string, developer?: boolean) => string
```

## `ChatGroup` (interface)

```ts
created_at: string
id: string
initiator: "ui" | "sdk" | null
instructions: string
member_count: number
name: string
role: ChatGroupRole
session_count: number
updated_at: string
workspace_path: string
```

## `ChatGroupAsset` (interface)

```ts
is_dir: boolean
message: string
path: string
session_id: string | null
sha256: string
size: number
submitted_by: string
submitted_by_name: string
updated_at: string
```

## `ChatGroupAssetList` (interface)

```ts
group_id: string
items: ChatGroupAsset[]
```

## `ChatGroupMember` (interface)

```ts
added_at: string
added_by: string
display_name: string | null
role: ChatGroupRole
user_id: string
username: string
```

## `ChatGroupRole` (type)

```ts
export type ChatGroupRole = "owner" | "editor" | "viewer"
```

## `ChatGroupTask` (interface)

```ts
agent_started: boolean
can_open_session: boolean
created_at: string
created_by: string
description: string
due_date: string | null
group_id: string
id: string
number: number
owner_display_name: string
owner_left: boolean
owner_user_id: string
session_id: string | null
status: "done" | "todo" | "doing"
title: string
updated_at: string
```

## `ChatMessage` (interface)

```ts
blocks: ContentBlock[] | undefined
chat_run: RunTiming | undefined
client_request_id: string | undefined
compaction: CompactionInfo | undefined
content: MessageContent
context: ContextProjectionData | undefined
context_attachments: ContextAttachment[] | undefined
duration_ms: number | undefined
entry_id: string | undefined
kind: string | undefined
loop_name: string | undefined
memory_refs: MemoryRefInfo[] | undefined
parent_id: string | null | undefined
reasoning: string | undefined
refs: MessageRef[] | undefined
render_id: string | undefined
role: "error" | "user" | "assistant" | "tool"
status: "streaming" | "completed" | "paused" | "failed" | "interrupted" | undefined
timestamp: string | undefined
tool_calls: ToolCallInfo[] | undefined
topic_asset_refs: TopicAssetRef[] | undefined
```

## `CommandHandler` (type)

```ts
export type CommandHandler = (payload: unknown, meta: { toolCallId?: string }) => void
```

## `CompactionPreference` (type)

```ts
export type CompactionPreference = "default" | "economical"
```

## `ComputersResource` (class)

```ts
list: (sessionId: string) => Promise<SessionComputerList>
listAccount: () => Promise<AccountComputerList>
setEnabled: (sessionId: string, computer: string, enabled: boolean) => Promise<SessionComputer>
```

## `ConnectionStatus` (type)

```ts
export type ConnectionStatus = "connecting" | "connected" | "reconnecting" | "disconnected"
```

## `ConnectorApprovalStatus` (type)

```ts
export type ConnectorApprovalStatus = "exempt" | "review_required" | "unknown"
```

## `ConnectorArtifact` (interface)

```ts
artifact_id: string
content_type: string
download_path: string
expires_at: number | undefined
name: string
reference_scope: { connection_id: string; app_id?: string; }
sha256: string
size: number
```

## `ConnectorAuditEvent` (interface)

```ts
action: string | undefined
at: number | undefined
at_ms: number | undefined
capability: string | undefined
code: string | undefined
id: string | number | undefined
message: string | undefined
outcome: string | undefined
platform_code: string | undefined
platform_request_id: string | undefined
trace_id: string | undefined
type: string | undefined
```

## `ConnectorAuthorization` (interface)

```ts
activation_pending: boolean | undefined
app_id: string | undefined
attempt_id: string | undefined
authorization_result: { status: "waiting" | "complete" | "partial" | "incomplete"; mode: "automatic" | "manual"; capabilities: string[]; missing_permissions: { scope: string; identity: "bot" | "user"; status: string; }[]; next_action: string; manual_url?: string; } | undefined
authorization_url: string | undefined
capabilities: ConnectorCapability[] | undefined
catalog_revision: string | undefined
catalog_unavailable: boolean | undefined
connected: boolean | undefined
connection_id: string | undefined
current_step: ConnectorAuthorizationStep | undefined
delivery_bound: boolean
domains: ConnectorDomain[] | undefined
enabled: boolean | undefined
error: ConnectorAuthorizationFailure | undefined
expires_at: number | undefined
label: string | undefined
operations: ConnectorCapability[] | undefined
owner_open_id: string | undefined
permission_template: { id: string; name: string; source: string; } | undefined
permissions: ConnectorPermission[] | undefined
phase: "user" | "disconnected" | "authorization_required" | "connected" | "app" | "app_ready" | "permissions" | "expired" | "ready"
provider: "feishu" | "qq-mail" | "netease-mail" | undefined
push_identity: { platform: "feishu" | "email"; connection_id: string; app_id?: string; } | undefined
reference_scope: { connection_id: string; app_id?: string; } | undefined
revision: number | undefined
selected_capabilities: string[] | undefined
steps: ConnectorAuthorizationStep[] | undefined
subscription_state: "paused" | "not_bound" | "enabled" | "missing" | undefined
trace_id: string | undefined
user_authorized: boolean
```

## `ConnectorAuthorizationAction` (type)

```ts
export type ConnectorAuthorizationAction = "authorize" | "credentials" | "permissions" | "pause" | "resume" | "app" | "user" | "poll" | "finish" | "bind" | "cancel" | "check" | "remove"
```

## `ConnectorAuthorizationFailure` (interface)

```ts
code: string
message: string
next_action: string | undefined
platform_code: string | undefined
platform_request_id: string | undefined
retryable: boolean
trace_id: string
```

## `ConnectorAuthorizationOptions` (interface)

```ts
attempt_id: string | undefined
authorization_code: string | undefined
capabilities: string[] | undefined
email: string | undefined
enable: boolean | undefined
expected_connection_id: string | undefined
```

## `ConnectorAuthorizationPlan` (interface)

```ts
admin_review_capabilities: string[] | undefined
blocked_capabilities: string[]
capabilities: ConnectorCapability[]
permissions_url: string | undefined
ready_capabilities: string[] | undefined
recovery_requirements: { connection_id: string; app_id: string; capabilities: string[]; identity: "bot" | "user"; mode: "automatic" | "manual" | "enable"; required_scopes: string[]; scopes: string[]; next_action: string; manual_url?: string; }[] | undefined
requested_scopes: string[]
unknown_capabilities: string[] | undefined
unsupported_capabilities: string[] | undefined
user_authorization_capabilities: string[] | undefined
```

## `ConnectorAuthorizationStep` (interface)

```ts
action: string | undefined
at: number
capabilities: string[] | undefined
id: string
message: string
state: string
```

## `ConnectorCapability` (interface)

```ts
actor: string | undefined
approval: ConnectorApprovalStatus | undefined
approval_evidence: string | undefined
capability_id: string | undefined
category: string | undefined
category_name: string | undefined
default: boolean | undefined
description: string
effect: string | undefined
evidence: string | undefined
executable: boolean | undefined
id: string
identity: "user" | "bot"
limitations: string[]
name: string
next_action: string | undefined
reason: string | undefined
required_scopes: string[] | undefined
scope_alternatives: string[] | undefined
scopes: string[]
status: "unknown" | "available" | "not_selected" | "permission_required" | "user_auth_required" | "app_required" | "unsupported" | "temporarily_unavailable"
tool_name: string | undefined
verified_at: number | undefined
```

## `ConnectorConnection` (interface)

```ts
account_label: string
revision: number
status: "disconnected" | "connected" | "auth_required"
verified_at: string
```

## `ConnectorConnectionView` (interface)

```ts
authorization: { type: "browser" | "device" | "managed"; url: string; } | null | undefined
config: SessionPluginConfigState
connection: ConnectorConnection
description: string | undefined
display_name: string | undefined
name: string
url: string | null | undefined
```

## `ConnectorDiagnostics` (interface)

```ts
audit_events: ConnectorAuditEvent[]
connection: ConnectorAuthorization
runtime: ConnectorRuntimeDiagnostics | { last_sync_at_ms: number; next_retry_at_ms: number; consecutive_failures: number; } | undefined
```

## `ConnectorDomain` (interface)

```ts
description: string | undefined
id: string
name: string
```

## `ConnectorDraft` (interface)

```ts
bearer_token: string | undefined
description: string
display_name: string
url: string | undefined
```

## `ConnectorPermission` (interface)

```ts
app_status: "unknown" | "missing" | "granted" | undefined
approval: string | undefined
approval_evidence: string | undefined
approval_status: ConnectorApprovalStatus | undefined
category_name: string | undefined
description: string | undefined
evidence: string | undefined
identity: "user" | "bot"
name: string
scope: string
status: string | undefined
template: boolean | undefined
user_status: "unknown" | "granted" | "not_granted" | undefined
```

## `ConnectorPushSetting` (interface)

```ts
default: string
description: string
id: string
next_push_at: number | null
options: { value: string; label: string; interval_seconds?: number; }[]
value: string
```

## `ConnectorPushSettings` (interface)

```ts
ack_reaction: boolean | undefined
ack_reaction_available: boolean | undefined
connection_id: string
items: ConnectorPushSetting[]
```

## `ConnectorPushSettingsResult` (type)

```ts
export type ConnectorPushSettingsResult =
  | (ConnectorPushSettings & { available: true })
  | { available: false; reason: string }
```

## `ConnectorQuestionnaire` (interface)

```ts
questions: { id: string; title: string; topic?: string; setting?: string; default: string; options: Array<{ value: string; label: string; rule?: string; setting_value?: string | boolean; text?: boolean; }>; }[]
```

## `ConnectorRuleGroup` (interface)

```ts
authorization: "unknown" | "required" | "authorized" | undefined
category: string | undefined
category_name: string | undefined
current: ConnectorRuleValue
default: ConnectorRuleValue
description: string
id: string
label: string
tool_details: { name: string; label: string; }[]
tools: string[]
```

## `ConnectorRules` (interface)

```ts
groups: ConnectorRuleGroup[]
```

## `ConnectorRuleValue` (type)

```ts
export type ConnectorRuleValue = "allow" | "off"
```

## `ConnectorRuntimeDiagnostics` (interface)

```ts
account_id: string
channel_events: { trace_id: string; at_ms: number; type: string; }[]
channel_state: string
deliveries: { delivery_id: string; status: string; attempt: number; next_at_ms: number; created_at_ms: number; }[]
delivery_attempts: { id: string | number; delivery_id: string; attempt: number; started_at_ms: number; finished_at_ms: number; status: string; }[]
last_event_at_ms: number
```

## `ConnectorsResource` (class)

```ts
authorization: (name: string, init?: RequestInit) => Promise<ConnectorAuthorization>
authorizationPlan: (name: string, capabilities: string[]) => Promise<ConnectorAuthorizationPlan>
authorize: (name: string, action: ConnectorAuthorizationAction, pushUrl?: string, options?: ConnectorAuthorizationOptions) => Promise<ConnectorAuthorization>
bindBrowserAuthorizationFrame: (frame: HTMLIFrameElement, name: string) => () => void
browserAuthorizationUrl: (name: string) => string
connect: (name: string, update: SessionPluginConfigUpdate & { session_id?: string; }, init?: RequestInit) => Promise<ConnectorConnectionView>
create: (draft: ConnectorDraft & { url: string; }) => Promise<{ name: string; }>
delete: (name: string) => Promise<{ name: string; }>
diagnostics: (name: string, init?: RequestInit) => Promise<ConnectorDiagnostics>
disconnect: (name: string) => Promise<ConnectorConnectionView>
downloadFile: (name: string, artifactId: string) => Promise<Blob>
guide: (name: string, init?: RequestInit) => Promise<{ description: string; content: string; questionnaire?: ConnectorQuestionnaire; }>
list: (init?: RequestInit) => Promise<{ connectors: AccountConnector[]; }>
listForSession: (sessionId: string, init?: RequestInit) => Promise<{ connectors: AccountConnector[]; }>
pushSettings: (name: string, init?: RequestInit) => Promise<ConnectorPushSettingsResult>
read: (name: string, init?: RequestInit) => Promise<ConnectorConnectionView>
rules: (name: string) => Promise<ConnectorRules>
setPushSettings: (name: string, changes: Record<string, string | boolean>, init?: RequestInit & { expectedConnectionId?: string; }) => Promise<ConnectorPushSettingsResult>
startBrowserAuthorization: (name: string, sessionId?: string) => Promise<{ session_id: string; view: ConnectorConnectionView; }>
startGeneration: ({ connector, onCreated, initiator }?: { connector?: Pick<AccountConnector, "name" | "display_name">; onCreated?: (created: { session_id: string; intent: string; }) => void | Promise<void>; initiator?: "ui" | "sdk"; }) => Promise<{ session_id: string; sent: boolean; }>
update: (name: string, draft: ConnectorDraft) => Promise<{ name: string; }>
updateRules: (name: string, set: Record<string, ConnectorRuleValue>) => Promise<ConnectorRules>
uploadFile: (name: string, file: Blob, fileName: string, requestId: string) => Promise<ConnectorArtifact>
verify: (name: string) => Promise<ConnectorConnectionView>
```

## `contentPreview` (function)

```ts
contentPreview: (content: MessageContent, maxLen?: number) => string
```

## `ContextAttachment` (interface)

```ts
action: "remove" | "restore" | undefined
content: string
data: Record<string, unknown> | null | undefined
files: { name: string; session_id?: string; path?: string; }[] | undefined
id: string
label: string
update_format: "snapshot" | "diff" | undefined
```

## `ContextSource` (interface)

```ts
arguments: Record<string, unknown> | undefined
source: string
```

## `CreateChatGroupTask` (interface)

```ts
description: string | undefined
due_date: string | null | undefined
owner_user_id: string
start_agent: boolean | undefined
title: string
```

## `CreateSessionRequest` (interface)

```ts
anonymous: boolean | undefined
biz_role_id: string | null | undefined
chat_group_id: string | null | undefined
compaction_preference: CompactionPreference | undefined
compaction_ratio: number | null | undefined
disable_tools: string[] | null | undefined
disabled_plugin_ids: string[] | undefined
enable_thinking: boolean | null | undefined
enabled_plugin_ids: string[] | undefined
env: Record<string, string> | undefined
excluded_computers: string[] | undefined
initiator: "ui" | "sdk" | undefined
intent: string | undefined
mcp_sources: McpSourceConfig[] | undefined
memory_enabled: boolean | null | undefined
model: string | null | undefined
session_solution_asset_id: string | null | undefined
session_solution_files: { path: string; content: string; }[] | undefined
skip_confirmations: boolean | undefined
solution_id: string | undefined
solution_ref: PublishedSolutionRef | undefined
solution_snapshot_session_id: string | undefined
```

## `DEFAULT_REPLAY_SPEED` (const)

```ts
DEFAULT_REPLAY_SPEED: ReplaySpeed
```

## `DeliveryChanges` (interface)

```ts
added: string[]
changed: string[]
removed: string[]
```

## `DeliveryReceipt` (interface)

```ts
code: string | undefined
executionId: string | null | undefined
itemId: string | undefined
message: string | undefined
queueStatus: string | undefined
requestId: string
status: "unknown" | "accepted" | "not_found" | "rejected"
```

## `ExchangeCodeParams` (interface)

```ts
androidApp: "ba" | "pa" | undefined
callbackUri: string | undefined
clientOrigin: string
code: string
codeVerifier: string | undefined
desktopApp: "ba" | "pa" | undefined
state: string
```

## `ExchangeCodeResult` (interface)

```ts
access_token: string
token_type: string
user: { id: string; username: string; display_name: string; avatar_url: string | null; }
```

## `FeishuBotArtifact` (interface)

```ts
artifact_id: string
content_type: string
download_path: string
expires_at: number | undefined
name: string
reference_scope: FeishuBotReferenceScope
sha256: string
size: number
```

## `FeishuBotAuthorizationAction` (type)

```ts
export type FeishuBotAuthorizationAction = "app" | "poll" | "cancel" | "check" | "finish" | "permissions" | "authorize"
```

## `FeishuBotAuthorizationOptions` (interface)

```ts
attempt_id: string | undefined
capabilities: string[] | undefined
```

## `FeishuBotConnection` (interface)

```ts
activation_pending: boolean | undefined
app_id: string | undefined
attempt_id: string | undefined
authorization_result: { status: "waiting" | "complete" | "partial" | "incomplete"; mode: "automatic" | "manual"; capabilities: string[]; missing_permissions: { scope: string; identity: "bot" | "user"; status: string; }[]; next_action: string; manual_url?: string; } | undefined
authorization_url: string | undefined
capabilities: ConnectorCapability[] | undefined
catalog_revision: string | undefined
catalog_unavailable: boolean | undefined
connected: boolean | undefined
connection_id: string
current_step: ConnectorAuthorizationStep | undefined
delivery_bound: boolean
domains: ConnectorDomain[] | undefined
enabled: boolean | undefined
error: ConnectorAuthorizationFailure | undefined
expires_at: number | undefined
label: string | undefined
operations: ConnectorCapability[] | undefined
owner_open_id: string | undefined
permission_template: { id: string; name: string; source: string; } | undefined
permissions: ConnectorPermission[] | undefined
phase: "user" | "disconnected" | "authorization_required" | "connected" | "app" | "app_ready" | "permissions" | "expired" | "ready"
provider: "feishu"
purpose: "bot"
push_identity: { platform: "feishu" | "email"; connection_id: string; app_id?: string; } | undefined
reference_scope: { connection_id: string; app_id?: string; }
revision: number | undefined
selected_capabilities: string[] | undefined
steps: ConnectorAuthorizationStep[] | undefined
subscription_state: "paused" | "not_bound" | "enabled" | "missing" | undefined
trace_id: string | undefined
user_authorized: boolean
```

## `FeishuBotCreateMessageRequest` (interface)

```ts
data: { receive_id: string; msg_type: "text" | "post" | "image" | "file" | "audio" | "media" | "interactive" | "share_chat" | "share_user" | "sticker"; content: string; }
params: { receive_id_type: "open_id" | "chat_id"; }
reference_scope: FeishuBotReferenceScope
request_id: string
```

## `FeishuBotHistoryRequest` (interface)

```ts
chat_id: string
chat_type: "p2p" | "group"
identity: "user" | "bot" | undefined
page_token: string | undefined
reference_scope: FeishuBotReferenceScope
```

## `FeishuBotMember` (interface)

```ts
member_id: string
member_id_type: string | undefined
name: string | undefined
```

## `FeishuBotMessagePage` (interface)

```ts
has_more: boolean | undefined
items: FeishuBotRawMessage[]
page_token: string | undefined
```

## `FeishuBotMessageRequest` (interface)

```ts
chat_id: string
chat_type: "p2p" | "group"
identity: "user" | "bot" | undefined
message_id: string
reference_scope: FeishuBotReferenceScope
```

## `FeishuBotNames` (interface)

```ts
chats: Record<string, string>
senders: Record<string, string>
```

## `FeishuBotOperationResult` (interface)

```ts
data: T | undefined
error: ConnectorAuthorizationFailure | undefined
ok: boolean
outcome: "unknown" | "failed" | "partial" | "success"
reference_scope: FeishuBotReferenceScope
trace_id: string
warning: ConnectorAuthorizationFailure | undefined
```

## `FeishuBotPlatformResult` (interface)

```ts
code: number
data: T
msg: string | undefined
```

## `FeishuBotRawMessage` (interface)

```ts
body: { content: string; } | undefined
chat_id: string | undefined
create_time: string | undefined
deleted: boolean | undefined
mentions: { key: string; id: string; id_type: string; name: string; tenant_key?: string; }[] | undefined
message_id: string
msg_type: string | undefined
parent_id: string | undefined
root_id: string | undefined
sender: { id: string; id_type: string; sender_type: string; tenant_key?: string; } | undefined
thread_id: string | undefined
update_time: string | undefined
updated: boolean | undefined
upper_message_id: string | undefined
```

## `FeishuBotReceipt` (interface)

```ts
chat_id: string | undefined
error: ConnectorAuthorizationFailure | undefined
identity: "bot" | undefined
message_id: string | undefined
operation_id: string
record_reason: string | undefined
record_status: "failed" | "stored" | "unavailable" | undefined
result: FeishuBotPlatformResult<T> | undefined
status: "unknown" | "succeeded" | "rejected" | "retryable_rejected"
```

## `FeishuBotReceiptQuery` (type)

```ts
export type FeishuBotReceiptQuery = FeishuBotScopedRequest & (
  { operation_id: string; idempotency_key?: never; request_id?: never } |
  { operation_id?: never; idempotency_key: string; request_id?: never } |
  { operation_id?: never; idempotency_key?: never; request_id: string }
)
```

## `FeishuBotReferenceScope` (interface)

```ts
app_id: string
connection_id: string
```

## `FeishuBotReplyRequest` (interface)

```ts
card_callback_enabled: boolean | undefined
idempotency_key: string
message_id: string
question: FeishuMessageQuestion | undefined
reference_scope: FeishuBotReferenceScope
text: string
```

## `FeishuBotReplyTypedMessageRequest` (interface)

```ts
data: Pick<{ receive_id: string; msg_type: "text" | "post" | "image" | "file" | "audio" | "media" | "interactive" | "share_chat" | "share_user" | "sticker"; content: string; }, "msg_type" | "content"> & { reply_in_thread?: boolean; }
params: { message_id: string; }
reference_scope: FeishuBotReferenceScope
request_id: string
```

## `FeishuBotResourceRequest` (interface)

```ts
chat_id: string | undefined
chat_type: "p2p" | "group" | undefined
file_key: string
message_id: string
reference_scope: FeishuBotReferenceScope
type: "image" | "file"
```

## `FeishuBotScopedRequest` (interface)

```ts
reference_scope: FeishuBotReferenceScope
```

## `FeishuBotSendRequest` (interface)

```ts
card_callback_enabled: boolean | undefined
chat_id: string | undefined
idempotency_key: string
question: FeishuMessageQuestion | undefined
reference_scope: FeishuBotReferenceScope
text: string
user_id: string | undefined
```

## `FeishuBotsResource` (class)

```ts
authorize: (id: string, action: FeishuBotAuthorizationAction, options?: FeishuBotAuthorizationOptions, init?: RequestInit) => Promise<FeishuBotConnection>
bind: (id: string, pushUrl: string, init?: RequestInit) => Promise<FeishuBotConnection>
create: (requestId: string, init?: RequestInit) => Promise<FeishuBotConnection>
createMessage: (id: string, request: FeishuBotCreateMessageRequest, init?: RequestInit) => Promise<FeishuBotOperationResult<FeishuBotReceipt>>
disconnect: (id: string, init?: RequestInit) => Promise<{ disconnected: boolean; }>
downloadArtifact: (id: string, artifactId: string, init?: RequestInit) => Promise<Response>
downloadResource: (id: string, request: FeishuBotResourceRequest, init?: RequestInit) => Promise<FeishuBotOperationResult<FeishuBotArtifact>>
get: (id: string, init?: RequestInit) => Promise<FeishuBotConnection>
getChatInfo: (id: string, request: FeishuBotScopedRequest & { chat_id: string; }, init?: RequestInit) => Promise<FeishuBotOperationResult<FeishuBotPlatformResult<{ chat_id?: string; name?: string; description?: string; }>>>
getDocument: (id: string, request: FeishuBotScopedRequest & { document_id: string; }, init?: RequestInit) => Promise<FeishuBotOperationResult<FeishuBotPlatformResult<{ document: { document_id: string; title: string; revision_id?: number; }; }>>>
getDocumentMetadata: (id: string, request: FeishuBotScopedRequest & { type: FeishuDocumentType; token: string; }, init?: RequestInit) => Promise<FeishuBotOperationResult<FeishuBotPlatformResult<FeishuDocumentMetadata>>>
getForwardedMessages: (id: string, request: FeishuBotMessageRequest, init?: RequestInit) => Promise<FeishuBotOperationResult<FeishuBotPlatformResult<FeishuBotMessagePage>>>
getHistory: (id: string, request: FeishuBotHistoryRequest, init?: RequestInit) => Promise<FeishuBotOperationResult<FeishuBotPlatformResult<FeishuBotMessagePage>>>
getMessage: (id: string, request: FeishuBotMessageRequest, init?: RequestInit) => Promise<FeishuBotOperationResult<FeishuBotPlatformResult<FeishuBotMessagePage>>>
getReceipt: <T = FeishuBotRawMessage>(id: string, request: FeishuBotReceiptQuery, init?: RequestInit) => Promise<FeishuBotOperationResult<FeishuBotReceipt<T>>>
getUserInfo: (id: string, request: FeishuBotScopedRequest & { user_id: string; }, init?: RequestInit) => Promise<FeishuBotOperationResult<FeishuBotPlatformResult<{ user: FeishuBotUser; }>>>
list: (init?: RequestInit) => Promise<{ items: FeishuBotConnection[]; }>
listChatBots: (id: string, request: FeishuBotScopedRequest & { chat_id: string; }, init?: RequestInit) => Promise<FeishuBotOperationResult<FeishuBotPlatformResult<{ items?: Array<{ app_id: string; name?: string; }>; }>>>
listChatMembers: (id: string, request: FeishuBotScopedRequest & { chat_id: string; page_token?: string; page_size?: number; }, init?: RequestInit) => Promise<FeishuBotOperationResult<FeishuBotPlatformResult<{ items: FeishuBotMember[]; has_more?: boolean; page_token?: string; }>>>
pause: (id: string, init?: RequestInit) => Promise<FeishuBotConnection>
replyMessage: (id: string, request: FeishuBotReplyRequest, init?: RequestInit) => Promise<FeishuBotOperationResult<FeishuBotReceipt>>
replyTypedMessage: (id: string, request: FeishuBotReplyTypedMessageRequest, init?: RequestInit) => Promise<FeishuBotOperationResult<FeishuBotReceipt>>
resolveNames: (id: string, request: FeishuBotScopedRequest & { message_ids: string[]; chat_ids: string[]; }, init?: RequestInit) => Promise<FeishuBotOperationResult<FeishuBotNames>>
resume: (id: string, init?: RequestInit) => Promise<FeishuBotConnection>
sendMessage: (id: string, request: FeishuBotSendRequest, init?: RequestInit) => Promise<FeishuBotOperationResult<FeishuBotReceipt>>
uploadArtifact: (id: string, file: Blob, filename: string, requestId: string, init?: RequestInit) => Promise<FeishuBotArtifact>
uploadFile: (id: string, request: FeishuBotUploadFileRequest, init?: RequestInit) => Promise<FeishuBotOperationResult<FeishuBotReceipt<{ file_key: string; }>>>
uploadImage: (id: string, request: FeishuBotScopedRequest & { request_id: string; data: { artifact_id: string; image_type: "message"; }; }, init?: RequestInit) => Promise<FeishuBotOperationResult<FeishuBotReceipt<{ image_key: string; }>>>
```

## `FeishuBotUploadFileRequest` (interface)

```ts
data: { artifact_id: string; file_type: "opus" | "mp4" | "pdf" | "doc" | "xls" | "ppt" | "stream"; duration?: number; }
reference_scope: FeishuBotReferenceScope
request_id: string
```

## `FeishuBotUser` (interface)

```ts
en_name: string | undefined
name: string | undefined
open_id: string | undefined
union_id: string | undefined
user_id: string | undefined
```

## `FeishuDocumentMetadata` (interface)

```ts
failed_list: { token: string; code: number; }[] | undefined
metas: { doc_token: string; doc_type: string; title: string; }[] | undefined
node: { node_token: string; obj_token: string; obj_type: string; title: string; } | undefined
```

## `FeishuDocumentType` (type)

```ts
export type FeishuDocumentType = "doc" | "docx" | "sheet" | "bitable" | "file" | "slides" | "mindnote" | "wiki"
```

## `FeishuMarkdownOptions` (interface)

```ts
card_callback_enabled: boolean | undefined
question: FeishuMessageQuestion | undefined
```

## `FeishuMessageQuestion` (interface)

```ts
id: string
options: { id: string; label: string; }[]
```

## `FileContentPart` (interface)

```ts
data: string
name: string
type: "file"
```

## `FileEntry` (interface)

```ts
created_at: number
is_dir: boolean
name: string
path: string
tags: string[] | undefined
```

## `FileOpenerInstance` (interface)

```ts
appToolNames: string[]
file: { path: string; name: string; revision: string; }
html: string
resourceMeta: Record<string, unknown>
title: string
token: string
```

## `formatAskUserAnswer` (function)

```ts
formatAskUserAnswer: (data: AskUserQuestionData, answer: AskUserAnswerData) => string
```

## `getBrowserCapability` (function)

```ts
getBrowserCapability: { (client: CapabilityClient, sessionId: string): Promise<BrowserCapability>; (client: AbortableCapabilityClient, sessionId: string, signal: AbortSignal): Promise<BrowserCapability>; }
```

## `getFileParts` (function)

```ts
getFileParts: (content: MessageContent) => FileContentPart[]
```

## `getImageParts` (function)

```ts
getImageParts: (content: MessageContent) => ImageUrlContentPart[]
```

## `getTextContent` (function)

```ts
getTextContent: (content: MessageContent) => string
```

## `groupMessagesByLoop` (function)

```ts
groupMessagesByLoop: (messages: ChatMessage[]) => MessageGroup[]
```

## `HeadlessResource` (class)

```ts
run: { <T = unknown>(prompt: string, options: HeadlessRunOptions & { schema: JsonSchemaObject; }): Promise<T>; (prompt: string, options?: HeadlessRunOptions): Promise<string>; }
runInSession: { <T = unknown>(sessionId: string, prompt: string, options: HeadlessRunOptions & { schema: JsonSchemaObject; }): Promise<T>; (sessionId: string, prompt: string, options?: HeadlessRunOptions): Promise<string>; }
runWithSession: { <T = unknown>(prompt: string, options: HeadlessRunOptions & { schema: JsonSchemaObject; }): Promise<HeadlessRunInSessionResult<T>>; (prompt: string, options?: HeadlessRunOptions): Promise<HeadlessRunInSessionResult<string>>; }
```

## `HomeSettings` (interface)

```ts
cases: string[] | undefined
content: "scenarios" | "skills" | "cases"
featured_skills: string[] | undefined
```

## `ImageUrlContentPart` (interface)

```ts
image_url: { url: string; source_path?: string; width?: number; height?: number; }
type: "image_url"
```

## `InputKind` (type)

```ts
export type InputKind = "user" | "external_event" | "system"
```

## `InstalledPack` (interface)

```ts
digest: string
enabled: boolean
files: Record<string, string>
manifest: PackManifest
source: "builtin" | "style" | "miniapp"
```

## `isBrowserDisabledError` (function)

```ts
isBrowserDisabledError: (error: unknown) => boolean
```

## `isMcpAppData` (function)

```ts
isMcpAppData: (value: unknown) => value is McpAppData
```

## `LlmResource` (class)

```ts
chat: { completions: { create: (body: ChatCompletionRequest, options?: { signal?: AbortSignal; }) => Promise<ChatCompletion>; }; }
```

## `LoginOptions` (interface)

```ts
height: number | undefined
timeoutMs: number | undefined
width: number | undefined
```

## `LoginResult` (interface)

```ts
token: string
user: { id?: string; username?: string; display_name?: string; } | undefined
```

## `McpAppArchive` (interface)

```ts
html: string
mimeType: string
plugin: string
previousToolInput: Record<string, unknown> | undefined
previousToolResult: Record<string, unknown> | undefined
resourceMeta: Record<string, unknown>
resourceUri: string
sourceId: string
toolInfo: McpAppToolInfo | undefined
toolInput: Record<string, unknown>
toolResult: Record<string, unknown>
```

## `McpAppCallRequest` (interface)

```ts
arguments: Record<string, unknown>
name: string
request_id: string
```

## `McpAppCallResponse` (interface)

```ts
replayed: boolean
response: Record<string, unknown>
```

## `McpAppContextState` (interface)

```ts
content: string
plugin: string | null
revision: string
server_alias: string | null
```

## `McpAppContextUpdate` (interface)

```ts
content: string
expected_revision: string | null
request_id: string
```

## `McpAppData` (interface)

```ts
mimeType: string
resourceMeta: Record<string, unknown>
resourceUri: string
sourceId: string
toolInput: Record<string, unknown>
toolResult: Record<string, unknown>
```

## `McpAppToolInfo` (interface)

```ts
id: string | undefined
tool: { name: string; title?: string; description?: string; inputSchema?: Record<string, unknown>; }
```

## `McpSourceConfig` (interface)

```ts
bearer_token: string | null | undefined
description: string | undefined
eager_tools: string[] | undefined
exposure: "lazy" | "eager" | undefined
id: string
include_tools: string[] | null | undefined
url: string
```

## `MemoryRefInfo` (interface)

```ts
content_preview: string
id: number
skill_name: string | null | undefined
```

## `MessageContent` (type)

```ts
export type MessageContent = string | MessageContentPart[]
```

## `MessageContentPart` (type)

```ts
export type MessageContentPart = TextContentPart | ImageUrlContentPart | FileContentPart
```

## `MessageRef` (type)

```ts
export type MessageRef = PluginRef | SkillRef
```

## `MiniappSummary` (interface)

```ts
hidden_by_me: boolean
icon: string | undefined
name: string
nav: string | undefined
permissions: PackPermission[] | undefined
right: string | undefined
title: string
```

## `MiniappUploadPreview` (interface)

```ts
added_permissions: PackPermission[] | undefined
builtin: boolean
collections: string[]
has_commands: boolean
hidden_by_me: boolean
http: { url: string; methods: string[]; headers?: Record<string, string>; }[] | undefined
icon: string | undefined
name: string
nav: string | undefined
permissions: PackPermission[] | undefined
persona: string | undefined
previous_http: { url: string; methods: string[]; headers?: Record<string, string>; }[] | undefined
right: string | undefined
secret_origins: Record<string, string[]> | undefined
secrets: string[] | undefined
summary: string | undefined
title: string
triggers: string[]
warnings: string[]
```

## `ModelCatalog` (interface)

```ts
baseUrl: string | undefined
default: string
defaultServiceModel: string | undefined
models: ModelOption[]
unavailableModelIds: string[] | undefined
unavailableProviderIds: string[] | undefined
```

## `ModelOption` (interface)

```ts
defaultReasoningLevel: string | undefined
id: string
label: string
reasoningLevels: string[] | undefined
serviceModelId: string | undefined
thinkingAvailable: boolean | undefined
```

## `ModelsResource` (class)

```ts
list: (options?: { signal?: AbortSignal; }) => Promise<ModelCatalog>
```

## `MountHandle` (interface)

```ts
destroy: () => void
update: ((data: T) => void) | undefined
```

## `MountRenderer` (type)

```ts
export type MountRenderer<T> = MountRendererObject<T> | ((target: HTMLElement, data: T) => MountResult<T>)
```

## `MountRendererObject` (interface)

```ts
match: ((data: T) => boolean) | undefined
mount: (target: HTMLElement, data: T) => MountResult<T>
```

## `MountResult` (type)

```ts
export type MountResult<T> = undefined | (() => void) | MountHandle<T>
```

## `normalizeMessageRefs` (function)

```ts
normalizeMessageRefs: (value: unknown) => MessageRef[]
```

## `normalizePluginRefs` (function)

```ts
normalizePluginRefs: (value: unknown) => PluginRef[]
```

## `normalizeTopicAssetRefs` (function)

```ts
normalizeTopicAssetRefs: (value: unknown) => TopicAssetRef[]
```

## `PackAction` (type)

```ts
export type PackAction =
  | { type: "new_chat"; prompt?: string; send?: boolean }
  | { type: "open"; target: string }
```

## `PackEvent` (interface)

```ts
created_at: string
dedupe_key: string
id: string
pack: string
payload: unknown
reason: string
status: "failed" | "pending" | "delivered" | "skipped"
type: string
version: string
```

## `PackLayoutOperation` (interface)

```ts
after: string | undefined
component: string | undefined
first: boolean | undefined
icon: string | undefined
op: "hide" | "show" | "add" | "move" | "set"
open_mode: "window" | "panel" | undefined
region: string | undefined
target: string | undefined
title: string | undefined
```

## `PackManifest` (interface)

```ts
appearance: StyleAppearance | undefined
collections: { name: string; title?: string; fields: Record<string, string>; }[] | undefined
components: ProfileComponent[] | undefined
default_style: string | undefined
home: HomeSettings | undefined
hooks: Record<string, unknown[]> | undefined
http: { url: string; methods: string[]; headers?: Record<string, string>; }[] | undefined
icon: string | undefined
kind: "style" | "unit" | "miniapp" | undefined
layout: PackLayoutOperation[] | undefined
limits: { daily_wakeups: number; consecutive_event_turns: number; } | undefined
locks: UnitLocks | undefined
miniapps: { name: string; open: boolean; }[] | undefined
name: string
permissions: string[] | undefined
persona: string | undefined
preview: string | undefined
skills_market_and_mine: boolean | undefined
strings: Record<string, string> | undefined
styles: { unavailable?: string[]; } | undefined
summary: string | undefined
title: string
triggers: { id: string; on: string; function: string; deliver: Record<string, unknown>; }[] | undefined
version: string
```

## `PackPageApiRequest` (interface)

```ts
body: unknown
method: "GET" | "POST"
path: string
query: Record<string, string | number | boolean> | undefined
```

## `PackPageApiResponse` (interface)

```ts
data: unknown
status: number
```

## `PackPageCompletionRequest` (interface)

```ts
max_tokens: number | undefined
messages: { [key: string]: unknown; role: string; content?: unknown; }[]
model: string | undefined
temperature: number | undefined
```

## `PackPageMethods` (interface)

```ts
api.request: Method<PackPageApiRequest, PackPageApiResponse>
clipboard.copy: Method<{ text: string; }, { copied: true; }>
events.emit: Method<{ type: string; payload: unknown; dedupe_key: string; }, PackEvent>
events.get: Method<{ id: string; }, PackEvent>
hook.get: Method<EmptyParams, HookResult>
hook.rotate: Method<EmptyParams, HookResult>
http.fetch: Method<{ method: string; url: string; query?: Record<string, string | number | boolean>; headers?: Record<string, string>; body?: unknown; }, { status: number; headers: Record<string, string>; data: unknown; }>
llm.complete: Method<PackPageCompletionRequest, ChatCompletion>
nav.open: Method<{ target: string; }, { opened: true; }>
records.clearSimulated: Method<Collection, { deleted: number; }>
records.delete: Method<PackPageRecordDelete, { deleted: boolean; }>
records.list: Method<Collection & PackRecordQuery, { items: PackRecord[]; }>
records.subscribe: Method<Collection, { subscribed: true; }>
records.unsubscribe: Method<Collection, { subscribed: false; }>
records.upsert: Method<PackPageRecordUpsert, PackRecord>
session.create: Method<{ tag?: string; title?: string; message?: string; request_id?: string; }, SessionId>
session.open: Method<SessionId, SessionId>
session.openByTag: Method<{ tag: string; }, SessionId>
session.send: Method<SessionId & { message: string; request_id?: string; }, { accepted: true; }>
session.status: Method<SessionId, PackSessionStatus>
```

## `PackPageRecordDelete` (interface)

```ts
collection: string
id: string
```

## `PackPageRecordUpsert` (interface)

```ts
collection: string
data: Record<string, string | number | boolean>
id: string | undefined
```

## `PackPageRequest` (type)

```ts
export type PackPageRequest<M extends keyof PackPageMethods = keyof PackPageMethods> = {
  [K in M]: {
    type: "blade:pack:request"
    id: string
    method: K
    params: PackPageMethods[K]["params"]
  }
}[M]
```

## `PackPageResponse` (type)

```ts
export type PackPageResponse<M extends keyof PackPageMethods = keyof PackPageMethods> = {
  type: "blade:pack:response"
  id: string
} & ({ result: PackPageMethods[M]["result"]; error?: never } | { error: string; result?: never })
```

## `PackPageSessionEvents` (interface)

```ts
subscribe: (sessionId: string, listener: (status: PackPageSessionFinished["status"]) => void, hasSubmitted: () => boolean) => () => void
```

## `PackPageSessionFinished` (interface)

```ts
session_id: string
status: "completed" | "failed" | "stopped"
type: "blade:pack:session_finished"
```

## `PackPageSessions` (interface)

```ts
create: (input: { tag?: string; title?: string; request_id?: string; }, signal: AbortSignal) => Promise<{ session_id: string; }>
send: (sessionId: string, message: string, signal: AbortSignal, requestId?: string) => Promise<boolean>
```

## `PackPermission` (interface)

```ts
label: string
name: string
note: string | undefined
routes: { method: string; pattern: string; query?: string[]; response?: PackResponseFields; }[]
```

## `PackProfile` (interface)

```ts
adjustments: ProfileAdjustment[]
agent: { hooks: { pack: string; hooks: Record<string, unknown[]>; }[]; persona: { pack: string; text: string; }[]; collections: { pack: string; name: string; title?: string; fields: Record<string, string>; }[]; }
appearance: StyleAppearance
hidden: string[]
home: HomeSettings | undefined
miniapps: MiniappSummary[] | undefined
packs: { name: string; version: string; title: string; }[]
permission_catalog: PackPermission[] | undefined
regions: Record<string, ProfileComponent[]>
skills_market_and_mine: boolean | undefined
strings: Record<string, string> | undefined
style: { name: string; title: string; }
style_locked: boolean | undefined
version: string
warnings: string[]
```

## `PackRecord` (interface)

```ts
data: Record<string, string | number | boolean>
id: string
rev: number
updated_at: string
```

## `PackRecordQuery` (interface)

```ts
filter: Record<string, string | number | boolean> | undefined
limit: number | undefined
offset: number | undefined
```

## `PackRecordsResource` (class)

```ts
delete: (pack: string, collection: string, id: string, init?: RequestInit) => Promise<{ deleted: boolean; }>
list: (pack: string, collection: string, query?: PackRecordQuery, init?: RequestInit) => Promise<{ items: PackRecord[]; }>
onChanged: (pack: string, collection: string, listener: () => void) => () => void
upsert: (pack: string, collection: string, data: PackRecord["data"], id?: string, init?: RequestInit) => Promise<PackRecord>
```

## `PackSessionStatus` (interface)

```ts
last_reply: { text: string; at: string; } | undefined
state: "running" | "idle" | "waiting_input"
tag: string | undefined
title: string
```

## `PacksResource` (class)

```ts
applyLayout: (ops: PersonalLayoutOperation[]) => Promise<PackProfile>
clearSimulated: (name: string, collection: string, init?: RequestInit) => Promise<{ deleted: number; }>
createSession: (name: string, input: { tag?: string; title?: string; request_id?: string; }, init?: RequestInit) => Promise<{ session_id: string; }>
emitEvent: (name: string, input: { type: string; payload: unknown; dedupe_key: string; }, init?: RequestInit) => Promise<PackEvent>
event: (name: string, id: string, init?: RequestInit) => Promise<PackEvent>
file: (name: string, path: string, init?: RequestInit) => Promise<string>
hookKey: (name: string, rotate?: boolean, init?: RequestInit) => Promise<{ configured: boolean; url: string; key?: string; }>
list: () => Promise<{ items: InstalledPack[]; }>
records: PackRecordsResource
reset: () => Promise<PackProfile>
sessionByTag: (name: string, tag: string, init?: RequestInit) => Promise<{ session_id: string; }>
sessionMembership: (name: string, sessionId: string, init?: RequestInit) => Promise<{ session_id: string; }>
sessionStatus: (name: string, sessionId: string, init?: RequestInit) => Promise<PackSessionStatus>
setMiniappHidden: (name: string, hidden: boolean) => Promise<PackProfile>
```

## `PaginatedSessionsResult` (interface)

```ts
content_match_truncated: boolean | undefined
indexing: boolean | undefined
items: SessionInfo[]
limit: number
offset: number
total: number
```

## `parseAskUserQuestion` (function)

```ts
parseAskUserQuestion: (toolResult: string | null | undefined) => AskUserQuestionData | null
```

## `parseSkillMessage` (function)

```ts
parseSkillMessage: (text: string, refs?: readonly SkillRef[]) => { skills: { id: string; label?: string; }[]; body: string; }
```

## `PersonalLayoutOperation` (interface)

```ts
op: "hide" | "show"
target: string
```

## `PhoneAccessKey` (interface)

```ts
connector_url: string
hub_url: string
key: string
```

## `PhoneDevice` (interface)

```ts
android_version: string | null | undefined
arch: string | null | undefined
created_at: string
daemon_version: string | null | undefined
enabled: boolean | undefined
hostname: string | null | undefined
id: string
label: string
last_seen_at: string | null | undefined
machine_id: string | undefined
model: string | null | undefined
online: boolean
os: string | null | undefined
serial: string | undefined
session_id: string | null | undefined
```

## `PhoneHealth` (interface)

```ts
dormant: boolean
online: boolean
pipeline: PhonePipeline | null
reason: string
```

## `PhoneList` (interface)

```ts
phones: PhoneDevice[]
```

## `PhonePipeline` (interface)

```ts
codec: string
height: number
last_frame_ago_ms: number
running: boolean
start_error: string
viewers: number
width: number
```

## `PhonesResource` (class)

```ts
getKey: () => Promise<PhoneAccessKey>
health: (sessionId: string, phoneId: string) => Promise<PhoneHealth>
listAccount: () => Promise<PhoneList>
listForSession: (sessionId: string) => Promise<PhoneList>
remove: (phoneId: string) => Promise<void>
resetKey: () => Promise<{ key: string; }>
revokeKey: () => Promise<void>
setEnabled: (sessionId: string, phoneId: string, enabled: boolean) => Promise<PhoneDevice>
wake: (sessionId: string, phoneId: string) => Promise<void>
whep: (sessionId: string, phoneId: string, offerSdp: string) => Promise<string>
```

## `PhoneState` (type)

```ts
export type PhoneState = "enabled" | "offline" | "idle"
```

## `PlanAgentRef` (interface)

```ts
agent: string
execution_id: string | undefined
request_id: string | undefined
```

## `PlanDocument` (interface)

```ts
nodes: PlanNode[]
phase: PlanPhase
plan_id: string
revision: number
title: string
```

## `PlanLeafStatus` (type)

```ts
export type PlanLeafStatus = "pending" | "running" | "done" | "failed" | "skipped"
```

## `PlanNode` (interface)

```ts
agent_ref: PlanAgentRef | undefined
depends_on: string[] | undefined
id: string
label: string
note: string | undefined
parent_id: string | undefined
status: PlanLeafStatus | undefined
```

## `PlanPhase` (type)

```ts
export type PlanPhase = "draft" | "executing" | "completed"
```

## `PluginFileOpener` (interface)

```ts
default: boolean | undefined
extensions: string[]
id: string
label: string
resource: string
server: string
```

## `PluginRef` (interface)

```ts
id: string
label: string
plugin: string
provider: "plugin"
server: string
```

## `postPackPageContext` (function)

```ts
postPackPageContext: (client: BladeClient, frame: Window, pack: string, sessionId: string | null, signal: AbortSignal) => Promise<void>
```

## `ProfileAdjustment` (interface)

```ts
id: string
region: string
title: string
visible: boolean
```

## `ProfileChangedPayload` (type)

```ts
export type ProfileChangedPayload = ProfileChangedPayloadSchema.ProfileChangedPayload
```

## `ProfileComponent` (interface)

```ts
action: PackAction | undefined
entry: string | undefined
icon: string | undefined
id: string
kind: "link" | "iframe" | "action" | undefined
open_mode: "window" | "panel" | undefined
pack: string | undefined
regions: string[]
reserved: boolean | undefined
title: string
title_override: boolean | undefined
url: string | undefined
```

## `ProfileResource` (class)

```ts
get: (init?: RequestInit) => Promise<PackProfile>
onChanged: (listener: (payload?: ProfileChangedPayload) => void) => () => void
```

## `ProvidersResponse` (interface)

```ts
password_enabled: boolean
providers: { name: string; authorize_url: string; }[]
```

## `ProviderTool` (interface)

```ts
annotations: { idempotentHint?: boolean; } | undefined
description: string | undefined
handler: (arguments_: Record<string, unknown>, context: { sessionId: string; signal: AbortSignal; executionId?: string; requestId?: string; toolCallId?: string; innerCallId?: string; }) => Promise<ProviderToolResult>
inputSchema: Record<string, unknown>
name: string
outputSchema: Record<string, unknown> | undefined
```

## `ProviderToolResult` (interface)

```ts
content: { type: "text"; text: string; }[]
isError: boolean | undefined
structuredContent: Record<string, unknown> | undefined
```

## `QueuedMessage` (interface)

```ts
content: string
created_at: string
error: string | undefined
id: string
next_turn_only: boolean | undefined
position: number
status: QueuedMessageStatus
target_run_id: string | undefined
updated_at: string
version: number
```

## `QueuedMessageStatus` (type)

```ts
export type QueuedMessageStatus = "pending" | "delivering" | "claimed" | "consumed" | "cancelled"
```

## `QueueOperationResult` (interface)

```ts
code: string | undefined
conflict: boolean
message: string | null
ok: boolean
snapshot: SessionQueueSnapshot | null
```

## `ReplayMode` (type)

```ts
export type ReplayMode = "sandbox_files_only" | "live_tools"
```

## `ReplayPreset` (type)

```ts
export type ReplayPreset = "formal" | "technical"
```

## `ReplaySettings` (interface)

```ts
hide_failed_tools: boolean | undefined
on_mismatch: "silent" | "ask" | undefined
show_input_hint: boolean | undefined
show_next_button: boolean | undefined
```

## `ReplaySnapshot` (interface)

```ts
isReplay: boolean
settings: ReplayState | undefined
sourceSessionId: string | null
speed: ReplaySpeed
```

## `ReplaySpeed` (type)

```ts
export type ReplaySpeed = 1 | 2 | 5
```

## `ReplayState` (interface)

```ts
autonomous_reason: string | null | undefined
ended_at: string | null | undefined
hide_failed_tools: boolean | undefined
mode: ReplayMode | undefined
next_input_hint: string | null | undefined
next_source_entry_id: string | null | undefined
on_mismatch: "silent" | "ask" | undefined
record_workspace_snapshots: boolean | undefined
show_input_hint: boolean | undefined
show_next_button: boolean | undefined
source_session_id: string | undefined
speed: ReplaySpeed | undefined
status: "replay" | "autonomous" | undefined
tool_failure: { id: string; tool: string; } | null | undefined
```

## `ReplayToolAction` (type)

```ts
export type ReplayToolAction = { id: string; choice: "retry" | "skip" | "stop" }
```

## `RunOptions` (interface)

```ts
compactionRatio: number | undefined
headless: boolean | undefined
model: string | undefined
outputSchema: Record<string, unknown> | undefined
runtimeEnv: Record<string, string> | undefined
timeoutMs: number | undefined
trace: boolean | undefined
```

## `RunResult` (interface)

```ts
chatRunId: string | undefined
events: unknown[]
result: unknown
sessionId: string
```

## `RunTrace` (interface)

```ts
configSnapshot: Record<string, unknown>
events: unknown[]
history: unknown[]
result: unknown
```

## `SandboxResource` (class)

```ts
execute: (input: SandboxScriptRequest) => Promise<SandboxScriptResult>
```

## `SandboxScriptRequest` (interface)

```ts
cwd: string
script: string
timeout: number | undefined
```

## `SandboxScriptResult` (interface)

```ts
error: string | null
exit_code: number | null
output: string
stdout: string
stdout_truncated: boolean
timed_out: boolean
```

## `SDK_NAME` (const)

```ts
SDK_NAME: "agent-client"
```

## `SDK_VERSION` (const)

```ts
SDK_VERSION: string
```

## `SendOptions` (interface)

```ts
approvePlan: ApprovePlanInput | undefined
askUserAnswer: Record<string, unknown> | undefined
batchKey: string | undefined
contextAttachments: ContextAttachment[] | undefined
contextSources: ContextSource[] | undefined
headless: boolean | undefined
inputKind: InputKind | undefined
mode: string | undefined
model: string | undefined
modeOverride: "planning" | "executing" | undefined
outputSchema: Record<string, unknown> | undefined
queuePriority: number | undefined
queueWhenRunning: boolean | undefined
reasoningLevel: string | undefined
receivedAt: string | undefined
refs: MessageRef[] | undefined
releaseNativeWait: boolean | undefined
replayDecision: "keep_replay" | "continue_replay" | undefined
requestId: string | undefined
signal: AbortSignal | undefined
thinkingOverride: boolean | undefined
timeZone: string | undefined
topicAssetRefs: TopicAssetRef[] | undefined
waitForSubscription: boolean | undefined
whatif: { from_step: number; quotes: Array<Record<string, unknown>>; deprecate_entry_ids: string[]; } | undefined
```

## `SessionComputer` (interface)

```ts
agent_runtimes: unknown[] | undefined
allowed_paths: string[] | undefined
arch: string | null | undefined
blade_home: string | null | undefined
created_at: string
daemon_version: string | null | undefined
enabled: boolean
home: string | null | undefined
hostname: string | null | undefined
id: string
label: string
last_seen_at: string | null | undefined
online: boolean
os: string | null | undefined
workspace: string | null | undefined
```

## `SessionConfig` (interface)

```ts
compactionPreference: CompactionPreference | undefined
compactionRatio: number | undefined
disableTools: string[] | undefined
enableThinking: boolean | undefined
env: Record<string, string> | undefined
mcpSources: McpSourceConfig[] | undefined
memoryEnabled: boolean | undefined
model: string | undefined
```

## `SessionConfiguration` (interface)

```ts
configuration: { solution_identity: Record<string, unknown> | null; solution_version: string | null; biz_role_id: string | null; biz_role_version: string | null; model: string | null; enable_thinking: boolean | null; memory_enabled: boolean; env: Record<string, string>; disable_tools: string[]; mcp_sources: Omit<McpSourceConfig, "bearer_token">[]; skip_confirmations: boolean; compaction_ratio: number | null; compaction_preference: CompactionPreference; }
revision: number
session_id: string
version: string | null
```

## `SessionDefinition` (interface)

```ts
config: SessionConfig | undefined
intent: string | undefined
skills: SkillDefinition[] | undefined
solution: SolutionDefinition | undefined
```

## `SessionDetail` (interface)

```ts
active_branch_tip: string | undefined
active_plan: PlanDocument | null | undefined
anonymous: boolean | undefined
ba_version: string | null | undefined
biz_role_id: string | null | undefined
chat_group_id: string | null | undefined
created_at: string
disable_tools: (string[] & string[]) | undefined
enable_thinking: boolean | null | undefined
env: Record<string, string> | undefined
history_busy: boolean | undefined
id: string
initiator: "unknown" | "ui" | "sdk" | null | undefined
intent: string
is_example: boolean | undefined
is_headless: boolean | undefined
is_persistent: boolean | undefined
is_pinned: boolean | undefined
match: SessionSearchMatch | null | undefined
memory_enabled: boolean | undefined
model: string | null | undefined
pack: string | undefined
parent_session_id: string | null | undefined
pinned_at: string | null | undefined
plan_summary: string | null | undefined
ports: SessionPortMapping[] | undefined
preview_url: string | null | undefined
replay_state: ReplayState | null | undefined
sandbox_version: string | null | undefined
scheduled_task_id: string | undefined
shared: boolean | undefined
solution: Solution | null | undefined
solution_id: string | null | undefined
solution_ref: PublishedSolutionRef | null | undefined
status: "completed" | "failed" | "interrupted" | "running" | "created" | "waiting_for_input"
subagent_name: string | null | undefined
subagent_readonly: boolean | null | undefined
updated_at: string
viewer_role: "owner" | "viewer" | undefined
workspace_path: string | null | undefined
```

## `SessionHistoryPage` (interface)

```ts
nodes: HistoryNode[]
total: number
```

## `SessionInfo` (type)

```ts
SessionInfo = type({
  id: "string",
  intent: "string",
  status: SessionStatus,
  created_at: "string",
  updated_at: "string",
  "shared?": "boolean",
  "anonymous?": "boolean",
  "memory_enabled?": "boolean",
  "is_persistent?": "boolean",
  "initiator?": "'ui' | 'sdk' | 'unknown' | null",
  "is_headless?": "boolean",
  "scheduled_task_id?": "string",
  "parent_session_id?": "string | null",
  "subagent_name?": "string | null",
  "subagent_readonly?": "boolean | null",
  "viewer_role?": "'owner' | 'viewer'",
  "model?": "string | null",
  "enable_thinking?": "boolean | null",
  "solution_id?": "string | null",
  "solution_ref?": "unknown",
  "biz_role_id?": "string | null",
  "solution?": "unknown",
  "plan_summary?": "string | null",
  "replay_state?": "unknown",
  "is_pinned?": "boolean",
  "pinned_at?": "string | null",
  "is_example?": "boolean",
  "ports?": "unknown",
  "disable_tools?": "string[]",
  "workspace_path?": "string | null",
  "ba_version?": "string | null",
  "sandbox_version?": "string | null",
  "pack?": "string",
  "chat_group_id?": "string | null",
  "match?": "unknown",
})
```

## `SessionQueueSnapshot` (interface)

```ts
items: QueuedMessage[]
pause_reason: string | null
paused: boolean
revision: number
session_id: string
```

## `SessionRequestEvidence` (type)

```ts
export type SessionRequestEvidence =
  | { requestId: string; status: "consumed"; executionId: string; pre_llm_rejected?: true }
  | { requestId: string; status: "not_found"; executionId?: never }
  | { requestId: string; status: "unknown"; reason: "request_identity_incomplete_or_conflicting"; executionId?: never }
```

## `SessionRunResult` (interface)

```ts
error: string | undefined
kind: "run_end"
output: string | undefined
pre_llm_rejected: true | undefined
run_id: string
status: "completed" | "failed" | "interrupted" | "waiting_for_input"
structured_result: T | undefined
```

## `SessionSetupError` (class)

```ts
cause: unknown
message: string
name: "SessionSetupError"
sessionId: string | undefined
stack: string | undefined
stage: SessionSetupStage
```

## `SessionSetupStage` (type)

```ts
export type SessionSetupStage = "solution" | "session" | "skill" | "connection"
```

## `SessionsResource` (class)

```ts
attachAppCli: (sessionId: string, definition: AppCliDefinition) => Promise<AppCliAttachment>
callFileOpener: (sessionId: string, body: { token: string; request_id: string; name: string; arguments: Record<string, unknown>; file?: "read" | "save"; base_revision?: string; }, init?: RequestInit) => Promise<{ response: Record<string, unknown>; file?: { revision: string; }; }>
callMcpApp: (sessionId: string, sourceId: string, request: { request_id: string; name: string; arguments: Record<string, unknown>; }, init?: RequestInit) => Promise<{ response: Record<string, unknown>; replayed: boolean; }>
checkoutSession: (sessionId: string, checkpointId: string, position: "before" | "turn_end", mode?: "both" | "conversation" | "code", linear?: boolean) => Promise<{ id: string; content: string; position: string; mode?: string; files_restored?: boolean; linear?: boolean; history_committed?: boolean; file_checkpoint_cleanup_failed?: boolean; warning?: string; }>
connect: (sessionId: string) => Promise<AgentSession>
copyFile: (sessionId: string, filePath: string) => Promise<{ path: string; }>
countFiles: (sessionId: string, dirPath?: string) => Promise<number>
create: (request?: CreateSessionRequest | SessionDefinition) => Promise<AgentSession>
createSession: (intent?: string) => Promise<{ session_id: string; }>
createSessionWithRequest: (request: CreateSessionRequest) => Promise<{ session_id: string; }>
createShare: (sessionId: string) => Promise<ShareLinkResult>
createWithProfile: (params: { intent: string; profile: SessionProfile; }) => Promise<{ session_id: string; }>
deleteAnonymousSession: (sessionId: string) => Promise<{ deleted: boolean; }>
deleteFile: (sessionId: string, filePath: string) => Promise<void>
deleteSession: (sessionId: string, options?: { deleteWorkspace?: boolean; }) => Promise<{ deleted: boolean; workspace_deleted?: boolean; }>
downloadFile: (sessionId: string, filePath: string, downloadName?: string) => Promise<void>
exportSession: (sessionId: string) => Promise<void>
fetchImage: (sessionId: string, assetId: string, preview?: boolean) => Promise<Blob>
fetchSessionPluginIcon: (sessionId: string, name: string) => Promise<Blob>
fetchSharedImage: (token: string, assetId: string, preview?: boolean) => Promise<Blob>
getBackgroundTask: (sessionId: string, taskId: string, tail?: number, init?: RequestInit) => Promise<BackgroundTask>
getDownloadDirUrl: (sessionId: string, dirPath: string) => string
getMcpApp: (sessionId: string, sourceId: string, init?: RequestInit) => Promise<McpAppArchive>
getMcpAppContext: (sessionId: string, sourceId: string, init?: RequestInit) => Promise<McpAppContextState>
getReplayPreview: (sessionId: string) => Promise<ReplayPreview>
getRequestEvidence: (sessionId: string, requestId: string, init?: RequestInit) => Promise<SessionRequestEvidence>
getRunResult: <T = unknown>(sessionId: string, runId: string, init?: RequestInit) => Promise<SessionRunResult<T> | null>
getSession: (sessionId: string, init?: RequestInit) => Promise<SessionDetail>
getSessionCheckpoints: (sessionId: string, init?: RequestInit) => Promise<{ nodes: CheckpointNode[]; leaf_id: string | null; }>
getSessionConfiguration: (sessionId: string, init?: RequestInit) => Promise<SessionConfiguration>
getSessionContextStats: (sessionId: string, init?: RequestInit) => Promise<SessionContextStats>
getSessionHistory: (sessionId: string, init?: RequestInit) => Promise<SessionHistory>
getSessionHistoryPage: (sessionId: string, page: { offset: number; limit: number; }, init?: RequestInit) => Promise<SessionHistoryPage>
getSessionPluginConfig: (sessionId: string, name: string, init?: RequestInit, scope?: "personal" | "global") => Promise<{ plugin: string; config: SessionPluginConfigState; can_configure_global?: boolean; host?: SessionPluginHostState | null; }>
getSessionTasks: (sessionId: string) => Promise<Task[]>
getSessionTurnCommands: (sessionId: string, init?: RequestInit) => Promise<HistoricalCommand[]>
getSessionTurnIndex: (sessionId: string) => Promise<SessionTurnIndex>
getSessionTurns: (sessionId: string) => Promise<TurnProjection[]>
getSessionTurnsPage: (sessionId: string, options?: SessionTurnsQuery, init?: RequestInit) => Promise<SessionTurnsPage>
getSharedSession: (token: string) => Promise<TurnProjection[]>
importReplay: (file: File, options: { mode: ReplayMode; preset?: ReplayPreset; name?: string; }) => Promise<{ session_id: string; }>
importSession: (file: File, name?: string, solutionOverride?: string | null | ImportSessionOptions) => Promise<{ session_id: string; }>
listAnonymousSessions: () => Promise<Array<{ id: string; intent: string; created_at: string; status: string; }>>
listBackgroundTasks: (sessionId: string, init?: RequestInit) => Promise<BackgroundTask[]>
listDir: (sessionId: string, dirPath: string, showHidden?: boolean) => Promise<FileEntry[]>
listResultFeedback: (sessionId: string) => Promise<ResultFeedback[]>
listSessionPlugins: (sessionId: string, init?: RequestInit) => Promise<{ plugins: SessionPlugin[]; sync_version: number; sync_pending: boolean; }>
listSessions: (solution_id?: string) => Promise<SessionInfo[]>
listSessionsPaginated: (params: ListSessionsPageParams) => Promise<PaginatedSessionsResult>
listSessionsWithSkillData: () => Promise<SkillDevSession[]>
onMcpAppChanged: (sessionId: string, sourceId: string, listener: () => void) => () => void
openFileOpener: (sessionId: string, body: { plugin: string; opener: string; path: string; }, init?: RequestInit) => Promise<FileOpenerInstance>
pinSession: (sessionId: string, pinned: boolean) => Promise<SessionInfo>
prepareSessionPluginConfig: (sessionId: string, name: string, init?: RequestInit) => Promise<{ plugin: string; config: SessionPluginConfigState; }>
previewImport: (file: File) => Promise<ImportPreview>
probeSessionUrl: (sessionId: string, url: string) => Promise<{ reachable: boolean; requires_proxy: boolean; }>
putResultFeedback: (sessionId: string, assistantEntryId: string, feedback: { helpful: boolean; reason?: ResultFeedbackReason | null; }) => Promise<ResultFeedback>
renameFile: (sessionId: string, filePath: string, newName: string) => Promise<{ path: string; }>
restartSessionPluginHost: (sessionId: string, name: string) => Promise<{ host: SessionPluginHostState | null; }>
revokeShare: (sessionId: string, token: string) => Promise<{ revoked: boolean; }>
rewindSession: (sessionId: string, checkpointId: string) => Promise<{ id: string; content: string; history_committed?: boolean; file_checkpoint_cleanup_failed?: boolean; warning?: string; }>
searchOwnedContent: (params: { q: string; limit?: number; }, init?: RequestInit) => Promise<GlobalSearchResult>
sessionPluginIconUrl: (sessionId: string, name: string) => string
setSessionEnv: (sessionId: string, env: Record<string, string>) => Promise<SessionDetail>
setSessionPluginActivation: (sessionId: string, name: string, active: boolean, init?: RequestInit) => Promise<{ plugin: SessionPluginActivation; sync_version: number; }>
shareFile: (sessionId: string, sourcePath: string, linkName?: string, shareFolder?: string) => Promise<{ path: string; target: string; }>
startReplaySession: (sourceSessionId: string, speed?: ReplaySpeed, options?: ReplaySettings & { mode: ReplayMode; preset?: ReplayPreset; }) => Promise<{ session_id: string; }>
stopBackgroundTask: (sessionId: string, taskId: string) => Promise<BackgroundTaskStopResult>
switchBranch: (sessionId: string, checkpointId: string) => Promise<{ id: string; leaf_id: string; }>
updateMcpAppContext: (sessionId: string, sourceId: string, body: McpAppContextUpdate, init?: RequestInit) => Promise<{ status: "accepted"; revision: string; }>
updateReplaySession: (sessionId: string, payload: ReplaySettings & { speed?: ReplaySpeed; status?: "autonomous"; record_workspace_snapshots?: boolean; tool_action?: ReplayToolAction; }) => Promise<{ replay_state: SessionInfo["replay_state"]; }>
updateSession: (sessionId: string, payload: { intent?: string; chat_group_id?: string | null; }) => Promise<SessionDetail>
updateSessionConfiguration: (sessionId: string, request: UpdateSessionConfigurationRequest) => Promise<SessionConfiguration>
updateSessionMemory: (sessionId: string, memoryEnabled: boolean) => Promise<{ memory_enabled: boolean; }>
updateSessionPluginConfig: (sessionId: string, name: string, update: SessionPluginConfigUpdate, init?: RequestInit, scope?: "personal" | "global") => Promise<{ plugin: string; config: SessionPluginConfigState; }>
updateSharing: (sessionId: string, shared: boolean) => Promise<{ shared: boolean; }>
uploadFiles: (sessionId: string, dirPath: string, files: FileList | File[] | UploadFileEntry[], options?: UploadFilesOptions) => Promise<{ uploaded: string[]; failed: string[]; results: Array<{ index: number; path?: string; error?: string; }>; }>
writeFile: (sessionId: string, filePath: string, content: string) => Promise<{ success: boolean; }>
```

## `SessionState` (interface)

```ts
activeBranchTip: string | null | undefined
activeCompaction: ActiveCompactionState | null
activePlan: PlanDocument | null | undefined
agentLoops: Record<string, AgentLoopInfo>
askAnswers: Record<string, AskUserAnswerData>
compactionPending: boolean
connection: ConnectionStatus
errorMessage: string | null
historyRevision: number
isStreaming: boolean
lastRun: { runId: string; status: string; result: unknown; } | null
loadingOlder: boolean
messages: ChatMessage[]
mode: "planning" | "executing" | null
nextBefore: string | null
parentSessionId: string | null | undefined
preparationError: { requestId: string; runId: string; code: string; message: string; } | null | undefined
queue: SessionQueueSnapshot
replay: ReplaySnapshot | null
sessionId: string
status: "completed" | "failed" | "interrupted" | "running" | "created" | "waiting_for_input" | null
subagentName: string | null | undefined
subagentReadonly: boolean | undefined
timelineRevision: number
turns: TurnProjection[]
viewerRole: "owner" | "viewer" | null
workflowRuns: Record<string, WorkflowRunState>
```

## `SessionStatus` (type)

```ts
SessionStatus = type(
  "'created' | 'running' | 'completed' | 'failed' | 'interrupted' | 'waiting_for_input'",
)
```

## `SessionTurnsPage` (interface)

```ts
currentMode: "planning" | "executing"
logCursor: { afterLogSeq: number; epoch: number; } | undefined
nextBefore: string | null
turns: TurnProjection[]
```

## `SessionTurnsQuery` (interface)

```ts
before: string | undefined
fromEntryId: string | undefined
limit: number | undefined
```

## `SkillDefinition` (interface)

```ts
files: SkillFile[]
name: string
```

## `SkillFile` (type)

```ts
export type SkillFile = TextFile & {
  /** 二进制内容使用 base64；省略时为 UTF-8 文本。 */
  encoding?: "utf-8" | "base64"
  executable?: boolean
}
```

## `SkillMentionAvailability` (interface)

```ts
installed: boolean | undefined
local: boolean | undefined
```

## `SkillRef` (interface)

```ts
id: string
label: string
provider: "skill"
```

## `SkinHiddenGroup` (interface)

```ts
entries: { id: string; title: string; }[]
region: "nav" | "right" | "composer" | "sidebar"
```

## `SkinUploadPreview` (interface)

```ts
appearance: StyleAppearance
hidden: string[]
hidden_groups: SkinHiddenGroup[]
ignored: string[]
name: string
title: string
```

## `SolutionDefinition` (type)

```ts
export type SolutionDefinition =
  | { id: string; role?: string }
  /** 自定义 Solution：文本文件路径均相对于 Solution 根目录。 */
  | { files: TextFile[]; role?: string }
```

## `StyleAppearance` (interface)

```ts
detail: "normal" | "lite"
theme: "default" | "military" | "win98" | "zny"
```

## `StyleSummary` (interface)

```ts
current: boolean
default: boolean
has_triggers: boolean
name: string
preview: string
source: "builtin" | "style"
summary: string
title: string
```

## `Subaccount` (interface)

```ts
avatar_url: string
id: string
name: string
status: string
```

## `TextContentPart` (interface)

```ts
text: string
type: "text"
```

## `TextFile` (type)

```ts
export type TextFile = {
  path: string
  content: string
}
```

## `TokenStorageMode` (type)

```ts
export type TokenStorageMode = "local" | "memory"
```

## `ToolCallInfo` (interface)

```ts
arguments: string
display_name: string | null | undefined
duration_ms: number | null | undefined
evidence: ToolEvidence[] | undefined
id: string
name: string
pending_question_ref: PendingQuestionRef | null | undefined
recorded_result: string | undefined
result: unknown
status: "done" | "error" | "cancelled" | "awaiting_answer" | "pending" | undefined
workflow_steps: WorkflowStepInfo[] | null | undefined
```

## `ToolEvidence` (interface)

```ts
branch: string
digest: string
id: string
loop: string
n: number
parent_tool_call_id: string | undefined
plugin: string
server: string
source: string
text: string
title: string
tool_call_id: string
url: string | undefined
```

## `ToolProvider` (class)

```ts
dispose: () => void
ready: () => Promise<void>
reconnect: () => void
url: string
```

## `ToolProviderOptions` (interface)

```ts
capability: string
getContext: ((arguments_: Record<string, unknown>, context: { sessionId: string; signal: AbortSignal; executionId?: string; requestId?: string; receivedAt?: string; timeZone?: string; previous?: Record<string, Record<string, unknown>>; }) => ContextAttachment[] | Promise<ContextAttachment[]>) | undefined
onError: ((error: Error) => void) | undefined
providerId: string
tools: ProviderTool[]
```

## `TopicAssetRef` (interface)

```ts
path: string
topic_id: string
```

## `transformSlashCommand` (function)

```ts
transformSlashCommand: (skillName: string, rawInput: string, _availability?: SkillMentionAvailability) => string
```

## `UnitDelivery` (interface)

```ts
format: "blade-unit/1"
miniapps: UnitPackageFile[]
styles: UnitPackageFile[]
unit: Omit<PackManifest, "version"> & { version?: string; }
```

## `UnitImportPreview` (interface)

```ts
copy: DeliveryChanges
entries: DeliveryChanges
miniapp_permissions: MiniappUploadPreview[] | undefined
miniapps: DeliveryChanges
styles: DeliveryChanges
warnings: string[]
```

## `UnitLocks` (interface)

```ts
hidden: string[] | undefined
style: boolean | undefined
```

## `UnitMiniappsResource` (class)

```ts
preview: (input: Blob, init?: RequestInit) => Promise<MiniappUploadPreview>
remove: (name: string, init?: RequestInit) => Promise<{ ok: boolean; }>
secrets: (name: string, init?: RequestInit) => Promise<Record<string, "unfilled" | "filled" | "changed">>
setSecret: (name: string, key: string, value: string, origins: string[], init?: RequestInit) => Promise<Record<string, "unfilled" | "filled" | "changed">>
upload: (input: Blob, init?: RequestInit) => Promise<{ ok: boolean; }>
```

## `UnitOverview` (interface)

```ts
brand_settings_url: string | undefined
miniapps: MiniappUploadPreview[] | undefined
paused: boolean
settings: PackManifest
styles: AdminSkinSummary[]
version: string
warnings: string[]
```

## `UnitPackageFile` (interface)

```ts
files: Record<string, string> | undefined
manifest: PackManifest
```

## `UnitPatch` (type)

```ts
export type UnitPatch = Partial<Pick<PackManifest, "default_style" | "locks" | "strings" | "layout" | "components" | "styles" | "miniapps" | "home" | "skills_market_and_mine">>
```

## `UnitResource` (class)

```ts
export: () => Promise<UnitDelivery>
get: (init?: RequestInit) => Promise<UnitOverview>
import: (input: UnitDelivery | string, init?: RequestInit) => Promise<{ ok: boolean; }>
patch: (input: UnitPatch, version?: string, init?: RequestInit) => Promise<{ ok: boolean; }>
pause: (init?: RequestInit) => Promise<{ ok: boolean; }>
previewImport: (input: UnitDelivery | string, init?: RequestInit) => Promise<UnitImportPreview>
resume: (init?: RequestInit) => Promise<{ ok: boolean; }>
```

## `UnitStylesResource` (class)

```ts
preview: (input: UnitPackageFile | string, init?: RequestInit) => Promise<SkinUploadPreview>
remove: (name: string, init?: RequestInit) => Promise<{ ok: boolean; }>
upload: (input: UnitPackageFile | string, init?: RequestInit) => Promise<{ ok: boolean; }>
```

## `UpdateChatGroupTask` (interface)

```ts
description: string | undefined
due_date: string | null | undefined
owner_user_id: string | undefined
status: "done" | "todo" | "doing" | undefined
title: string | undefined
```

## `UpdateSessionConfigurationRequest` (interface)

```ts
biz_role_id: string | undefined
compaction_preference: CompactionPreference | undefined
compaction_ratio: number | null | undefined
disable_tools: string[] | undefined
enable_thinking: boolean | null | undefined
env: Record<string, string> | undefined
expected_revision: number | undefined
mcp_sources: McpSourceConfig[] | undefined
memory_enabled: boolean | undefined
model: string | undefined
session_solution_asset_id: string | undefined
session_solution_files: { path: string; content: string; }[] | undefined
skip_confirmations: boolean | undefined
solution_id: string | undefined
solution_ref: PublishedSolutionRef | undefined
version: string
```

## `UploadFileEntry` (type)

```ts
export type UploadFileEntry = File | { file: File; name: string }
```

## `UploadFilesOptions` (interface)

```ts
onProgress: ((progress: UploadProgress) => void) | undefined
```

## `UploadProgress` (interface)

```ts
loaded: number
percent: number | undefined
total: number | undefined
```

## `userFacingErrorText` (function)

```ts
userFacingErrorText: (message: string) => string
```

## `UserInfo` (interface)

```ts
auth_type: "casdoor"
avatar_url: string | null
display_name: string | null | undefined
id: string
is_admin: boolean | undefined
token: string
username: string
```

## `WorkflowRunEntry` (type)

```ts
export type WorkflowRunEntry =
  /** status:步骤终态(done / error / cancelled);落史与直播的终态更新都会带上。 */
  | { kind: "step"; stepId: string; desc: string; stepKind: string; status?: string }
  /** stepId:这行属于哪一步。并行分支的输出不按宣告顺序到达,不能按位置归到上一步。 */
  | { kind: "log"; text: string; stepId?: string }
```

## `WorkflowRunState` (interface)

```ts
entries: WorkflowRunEntry[]
name: string
status: "running" | "done" | "error" | "cancelled"
toolCallId: string
```

## `WorkflowStepInfo` (interface)

```ts
desc: string | undefined
log_seq: number | undefined
output: string | undefined
seq: number | undefined
status: string | undefined
step_id: string
step_kind: string | undefined
```

