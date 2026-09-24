# @blade-hq/agent-react 公共 API 报告

> 本文件由 `scripts/public-api-report.mjs` 生成，请勿手改。
> 公共面变更时重新生成本报告，并同步更新 README 对应章节——CI 会校验两者。

共 397 个公开声明。

## `acceptedPostChatFollowupCompletesLatestRun` (function)

```ts
acceptedPostChatFollowupCompletesLatestRun: (events: RawEvent[], updates: ProjectionUpdate[]) => boolean
```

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

## `AccountComputerList` (interface)

```ts
computers: AccountComputer[]
```

## `acknowledgeTurnEvents` (function)

```ts
acknowledgeTurnEvents: (acknowledge?: () => void) => void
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

## `AgentChat` (function)

```ts
AgentChat: (props: AgentChatProps) => JSX.Element
```

## `AgentChatProps` (interface)

```ts
classNames: ChatViewClassNames | undefined
commands: Record<string, (data: unknown) => void> | undefined
createOptions: CreateSessionRequest | undefined
onFollowupInteraction: ((event: FollowupInteractionEvent) => void) | undefined
onSessionCreated: ((sessionId: string) => void) | undefined
onSessionReady: ((session: AgentSession) => void) | undefined
placeholder: string | undefined
renderers: ChatViewRenderers | undefined
sessionId: string | undefined
sessionPluginControls: ((sessionId: string) => ReactNode) | undefined
slots: ChatViewSlots | undefined
theme: "light" | "dark" | undefined
```

## `AgentComputerLaunchOutcome` (type)

```ts
export type AgentComputerLaunchOutcome = "pending" | "succeeded" | "failed" | "unknown"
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
queueMessage: (content: string) => Promise<QueueOperationResult>
refreshQueue: () => Promise<QueueOperationResult>
refreshRunningState: () => Promise<void>
reloadHistory: () => Promise<boolean>
reorderQueuedMessages: (expectedRevision: number, orderedIds: string[]) => Promise<QueueOperationResult>
resumeQueue: () => Promise<QueueOperationResult>
send: (content: MessageContent, options?: SendOptions) => Promise<boolean>
sessionId: string
setReplaySpeed: (speed: ReplaySpeed) => Promise<void>
stop: () => Promise<Record<string, unknown>>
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
sessionUpdated: { workspacePath?: string; chatGroupId?: string | null; intent?: string; status?: SessionStatus; model?: string | null; boundSkillId?: string | null; replayState?: Record<string, unknown> | null; }
taskListUpdated: { tasks: unknown[]; }
toolCall: { toolCall: ToolCallInfo; turn: TurnProjection; }
toolPreview: { sourcePath?: string; toolCallId: string; type: "resource-html" | "resource-uri" | "resource-file"; content: string; title: string; mcpApp?: McpAppData; }
toolResult: { toolCall: ToolCallInfo; turn: TurnProjection; source: "live" | "bootstrap_replay" | "reconnect_replay"; }
turnUpdated: { turn: TurnProjection; source: "live" | "bootstrap_replay" | "reconnect_replay"; }
workspaceChanged: { filePath?: string; paths?: string[]; workspacePath?: string; }
```

## `AgentTaskCard` (function)

```ts
AgentTaskCard: ({ title, status, activity, children, className, recordId }: AgentTaskCardProps) => JSX.Element
```

## `AgentTaskCardProps` (interface)

```ts
activity: string | undefined
children: ReactNode
className: string | undefined
recordId: string | undefined
status: AgentTaskStatus
title: string
```

## `AgentTaskStatus` (type)

```ts
export type AgentTaskStatus = "running" | "waiting_input" | "completed" | "failed" | "cancelled"
```

## `AllowedTags` (type)

```ts
export type AllowedTags = Record<string, string[]>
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

## `applyTurnPatch` (function)

```ts
applyTurnPatch: (state: SessionState, patch: PatchEnvelope) => SessionState
```

## `ArchivedFileInfo` (interface)

```ts
filename: string | null | undefined
relative_path: string | null | undefined
size_bytes: number | null | undefined
tool_name: string | null | undefined
```

## `ArchivedToolCallInfo` (interface)

```ts
archive_path: string | null | undefined
entry_id: string | null | undefined
replacement_content: string | null | undefined
tool_call_id: string | null | undefined
tool_name: string | null | undefined
```

## `AskUserAnswerData` (interface)

```ts
custom: Record<number, string>
note: string | undefined
selections: Record<number, number[]>
```

## `AskUserQuestionData` (interface)

```ts
questions: QuestionItem[]
source_loop: SourceLoopInfo | null | undefined
```

## `AskUserQuestionRendererProps` (interface)

```ts
answerData: AskUserAnswerData | undefined
answered: boolean
data: AskUserQuestionData
onAnswer: ((answer: string, toolCallId: string, answerData: AskUserAnswerData) => void) | undefined
sessionStatus: string
toolCallId: string
```

## `AsrAudioPayload` (type)

```ts
export type AsrAudioPayload =
  | ArrayBuffer
  | Uint8Array
  | { pcm: ArrayBuffer | Uint8Array; request_id?: string }
```

## `AssistantTextRendererProps` (interface)

```ts
compact: boolean
message: ChatMessage
sessionId: string | undefined
streaming: boolean
```

## `AttachAppOptions` (interface)

```ts
cli: AppCliDefinition | undefined
getContext: () => Record<string, unknown> | Promise<Record<string, unknown>>
```

## `AuthBusyReconnect` (class)

```ts
cancel: () => void
pending: boolean
schedule: (error: unknown, reconnect: () => void) => boolean
```

## `authBusyRetryDelayMs` (function)

```ts
authBusyRetryDelayMs: (error: unknown) => number | null
```

## `AuthResource` (class)

```ts
exchangeCode: (params: ExchangeCodeParams) => Promise<ExchangeCodeResult>
getMe: () => Promise<UserInfo>
getProviders: () => Promise<ProvidersResponse>
login: (options?: LoginOptions) => Promise<LoginResult>
logout: () => Promise<{ logout_url: string; }>
logoutToken: () => void
```

## `BackgroundTask` (interface)

```ts
command: string
description: string | undefined
elapsed_seconds: number
exit_code: number | null | undefined
failure_reason: string | null | undefined
finished_at: number | null | undefined
id: string
log_path: string | null | undefined
output: string | undefined
output_lines_count: number | undefined
output_preview: string[] | undefined
started_at: number | null | undefined
status: "failed" | "running" | "cancelled" | "starting" | "cancelling" | "succeeded" | "lost"
```

## `BackgroundTaskStopResult` (interface)

```ts
message: string
ok: boolean
reason: string | null | undefined
task: BackgroundTask | null | undefined
```

## `BackgroundWakeNotice` (function)

```ts
BackgroundWakeNotice: () => JSX.Element
```

## `BizRole` (interface)

```ts
description: string | null | undefined
id: string
name: string
preview: { url: string; title?: string | null; } | null | undefined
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

## `BladeClient` (class)

```ts
auth: AuthResource
blob: (method: HttpMethod, path: string) => Promise<Blob>
buildAuthedUrl: (path: string) => string
chatGroups: ChatGroupsResource
computers: ComputersResource
fetch: (method: HttpMethod, path: string, init?: BladeFetchInit, isRetry?: boolean) => Promise<Response>
formData: (method: HttpMethod, path: string, form: FormData, options?: { expectOk?: boolean; onUploadProgress?: (progress: UploadProgress) => void; }) => Promise<Response>
hasToken: () => boolean
headless: HeadlessResource
hub: SessionHub
json: <T>(method: HttpMethod, path: string, body?: unknown) => Promise<T>
jsonFromInit: <T>(path: string, init?: RequestInit) => Promise<T>
login: (options?: LoginOptions) => Promise<LoginResult>
logoutToken: () => void
models: ModelsResource
onSocketReplaced: (listener: () => void) => () => void
options: BladeClientOptions
plugins: PluginsResource
requestCommand: (event: string, payload: Record<string, unknown>, timeoutMs: number) => Promise<Record<string, unknown>>
responseFromInit: (path: string, init?: RequestInit) => Promise<Response>
sessions: SessionsResource
setBaseUrl: (baseUrl: string) => void
setToken: (token: string | null) => void
siteVisits: SiteVisitsResource
socket: () => TypedSocket
text: (method: HttpMethod, path: string) => Promise<string>
textFromInit: (path: string, init?: RequestInit) => Promise<string>
token: string | null
```

## `BladeClientOptions` (interface)

```ts
baseUrl: string
commandTransport: ((event: string, payload: Record<string, unknown>, send: () => Promise<Record<string, unknown>>) => Promise<Record<string, unknown>>) | undefined
fetchImpl: { (input: RequestInfo | URL, init?: RequestInit): Promise<Response>; (input: string | URL | Request, init?: RequestInit): Promise<Response>; } | undefined
onRefreshSuccess: (() => void | Promise<void>) | undefined
socketToken: string | (() => string | null | undefined) | undefined
token: string | (() => string | null | undefined) | undefined
tokenStorage: TokenStorageMode | undefined
```

## `BladeProvider` (function)

```ts
BladeProvider: ({ client, children }: BladeProviderProps) => JSX.Element
```

## `BladeProviderProps` (interface)

```ts
children: ReactNode
client: BladeClient
```

## `buildMessageContent` (function)

```ts
buildMessageContent: (text: string, attachments: Array<{ kind: "file"; name: string; uploadedPath?: string; textContent?: string | null; mimeType?: string; }>) => MessageContent
```

## `buildToolUiCardKey` (function)

```ts
buildToolUiCardKey: (toolCallId: string, type: ToolUiCardContentType, content: string, sourcePath?: string) => string
```

## `canCancelQueuedMessage` (function)

```ts
canCancelQueuedMessage: (item: QueuedMessage) => boolean
```

## `canDeliverQueuedMessage` (function)

```ts
canDeliverQueuedMessage: (item: QueuedMessage) => boolean
```

## `canEditQueuedMessage` (function)

```ts
canEditQueuedMessage: (item: QueuedMessage) => boolean
```

## `canToggleComputer` (function)

```ts
canToggleComputer: (computer: SessionComputer) => boolean
```

## `catalogToConnectorItems` (function)

```ts
catalogToConnectorItems: (catalog: PluginCatalogEntry[]) => PluginConnectorItem[]
```

## `ChatCompletionTool` (interface)

```ts
function: { name: string; description?: string; parameters?: Record<string, unknown>; }
type: "function"
```

## `ChatEnd` (interface)

```ts
duration_ms: number
status: string
```

## `ChatEndPayload` (interface)

```ts
cancelled_client_request_ids: unknown
pause_tool_data: Record<string, unknown> | undefined
queued: boolean | undefined
status: string | undefined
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
name: string
session_count: number
updated_at: string
workspace_path: string
```

## `ChatGroupsResource` (class)

```ts
create: (payload: { name: string; instructions?: string; initiator?: "ui" | "sdk"; }) => Promise<ChatGroup>
delete: (groupId: string, options?: { deleteWorkspace?: boolean; }) => Promise<{ deleted: boolean; deleted_sessions: number; }>
list: () => Promise<ChatGroup[]>
update: (groupId: string, payload: { name?: string; instructions?: string; }) => Promise<ChatGroup>
```

## `ChatMessage` (interface)

```ts
blocks: ContentBlock[] | undefined
compaction: CompactionInfo | undefined
content: MessageContent
context: ContextProjectionData | undefined
duration_ms: number | undefined
entry_id: string | undefined
kind: string | undefined
loop_name: string | undefined
memory_refs: MemoryRefInfo[] | undefined
parent_id: string | null | undefined
reasoning: string | undefined
render_id: string | undefined
role: "error" | "user" | "assistant" | "tool"
status: "streaming" | "completed" | "paused" | "failed" | "interrupted" | undefined
timestamp: string | undefined
tool_calls: ToolCallInfo[] | undefined
```

## `ChatView` (function)

```ts
ChatView: (props: ChatViewProps) => JSX.Element
```

## `ChatViewClassNames` (interface)

```ts
agentLoop: string | undefined
askCard: string | undefined
askOption: string | undefined
assistantText: string | undefined
assistantTurn: string | undefined
banner: string | undefined
chatInput: string | undefined
empty: string | undefined
errorBar: string | undefined
errorMessage: string | undefined
fileCard: string | undefined
followup: string | undefined
followupAction: string | undefined
inputInner: string | undefined
inputToolbar: string | undefined
memoryRefs: string | undefined
messageList: string | undefined
messagesContent: string | undefined
messagesScroll: string | undefined
planPanel: string | undefined
queuePanel: string | undefined
root: string | undefined
scrollToBottom: string | undefined
textarea: string | undefined
thinking: string | undefined
toolRow: string | undefined
userBubble: string | undefined
userMessage: string | undefined
```

## `ChatViewProps` (interface)

```ts
classNames: ChatViewClassNames | undefined
commands: Record<string, (data: unknown) => void> | undefined
createOptions: CreateSessionRequest | undefined
llm: (LlmChatOptions & { advanced?: boolean | LlmAdvancedSettings; onOverrideChange?: (override: LlmOverride) => void; }) | undefined
mode: "agent" | "llm" | undefined
onFollowupInteraction: ((event: FollowupInteractionEvent) => void) | undefined
onLlmReady: ((handle: LlmChatHandle) => void) | undefined
onSessionCreated: ((sessionId: string) => void) | undefined
onSessionReady: ((session: AgentSession) => void) | undefined
placeholder: string | undefined
renderers: ChatViewRenderers | undefined
sessionId: string | undefined
sessionPluginControls: ((sessionId: string) => ReactNode) | undefined
slots: ChatViewSlots | undefined
theme: "light" | "dark" | undefined
```

## `ChatViewRenderers` (interface)

```ts
askUserQuestion: ((props: AskUserQuestionRendererProps) => ReactNode | null) | undefined
assistantText: ((props: AssistantTextRendererProps) => ReactNode | null) | undefined
planUpdate: ((props: PlanUpdateRendererProps) => ReactNode | null) | undefined
toolCall: ToolCallRenderer | undefined
userMessage: ((props: UserMessageRendererProps) => ReactNode | null) | undefined
```

## `ChatViewSlots` (interface)

```ts
emptyState: ReactNode
footer: ReactNode
header: ReactNode
```

## `classifyAgentComputerLaunchOutcome` (function)

```ts
classifyAgentComputerLaunchOutcome: (toolCall: { status?: string; result?: unknown; }) => AgentComputerLaunchOutcome
```

## `ClientProjectionBuilder` (class)

```ts
processBatch: (events: RawEvent[]) => ProjectionUpdate[]
processEvent: (event: RawEvent) => ProjectionUpdate[] | null
reset: () => void
seedSequence: (maxSeq: number) => void
```

## `CodeBlockOverrides` (type)

```ts
export type CodeBlockOverrides = Record<string, ComponentType<{ code: string }>>
```

## `collectInlineToolUiCards` (function)

```ts
collectInlineToolUiCards: (messages: ChatMessage[]) => InlineToolUiCardEntry[]
```

## `collectMemoryRefs` (function)

```ts
collectMemoryRefs: (messages: ChatMessage[]) => MemoryRefInfo[]
```

## `collectPreviewToolUiCards` (function)

```ts
collectPreviewToolUiCards: (messages: ChatMessage[]) => PreviewToolUiCardEntry[]
```

## `CommandEnvelope` (interface)

```ts
action: string
direction: "agent-to-host"
meta: { sessionId: string; toolCallId?: string; timestamp: number; }
payload: unknown
```

## `CommandHandler` (type)

```ts
export type CommandHandler = (payload: unknown, meta: { toolCallId?: string }) => void
```

## `CompactionInfo` (interface)

```ts
archived_count: number | null | undefined
archived_files: ArchivedFileInfo[] | null | undefined
archived_tool_calls: ArchivedToolCallInfo[] | null | undefined
compaction_id: string
failure_reason: string | null | undefined
fallback_applied: boolean | null | undefined
saved_ratio: number | null | undefined
summary_full: string | null | undefined
summary_preview: string | null | undefined
tokens_after: number | null | undefined
tokens_before: number | null | undefined
trigger: "auto" | "manual" | "forced_retry" | null | undefined
```

## `computerDaemonVersion` (function)

```ts
computerDaemonVersion: (computer: SessionComputer) => string
```

## `computerOS` (function)

```ts
computerOS: (computer: SessionComputer) => ComputerOS
```

## `ComputerOS` (type)

```ts
export type ComputerOS = "macos" | "windows" | "linux" | "unknown"
```

## `computerPlatformLabel` (function)

```ts
computerPlatformLabel: (computer: SessionComputer) => string
```

## `ComputersResource` (class)

```ts
list: (sessionId: string) => Promise<SessionComputerList>
listAccount: () => Promise<AccountComputerList>
setEnabled: (sessionId: string, computer: string, enabled: boolean) => Promise<SessionComputer>
```

## `computerState` (function)

```ts
computerState: (computer: SessionComputer) => ComputerState
```

## `ComputerState` (type)

```ts
export type ComputerState = "primary" | "enabled" | "offline" | "idle"
```

## `ConfiguringPlugin` (interface)

```ts
name: string
pendingActivation: boolean
```

## `connectEmbedded` (function)

```ts
connectEmbedded: (options: EmbeddedChatOptions) => EmbeddedChat
```

## `ConnectionStatus` (type)

```ts
export type ConnectionStatus = "connecting" | "connected" | "reconnecting" | "disconnected"
```

## `ConnectorPanel` (function)

```ts
ConnectorPanel: ({ client, sessionId, pendingPlugins, onPendingPluginsChange, pendingDisabledReason, onPluginsChanged, onSelectedChange, renderComputerSection, renderExternalAccounts, renderFooterActions, className, }: ConnectorPanelProps) => JSX.Element
```

## `ConnectorPanelProps` (interface)

```ts
className: string | undefined
client: BladeClient
onPendingPluginsChange: ((next: PluginConnectorSelection[]) => void) | undefined
onPluginsChanged: ((plugin: SessionPluginActivation) => void) | undefined
onSelectedChange: ((items: PluginConnectorItem[]) => void) | undefined
pendingDisabledReason: string | null | undefined
pendingPlugins: PluginConnectorSelection[] | undefined
renderComputerSection: ((query: string) => ReactNode) | undefined
renderExternalAccounts: ((query: string) => ReactNode) | undefined
renderFooterActions: (() => ReactNode) | undefined
sessionId: string | null
```

## `ContentBlock` (interface)

```ts
content: unknown
delivery_id: string | null | undefined
display_name: string | null | undefined
tool_call_id: string | null | undefined
tool_name: string | null | undefined
type: "text" | "thinking" | "tool_use" | "tool_result" | "tool_ui" | "tool_bridge" | "system_notification" | "mode_change" | "plan_status" | "ask_user_answer"
```

## `ContentDelta` (interface)

```ts
content: string
loop_name: string | undefined
```

## `contentPreview` (function)

```ts
contentPreview: (content: MessageContent, maxLen?: number) => string
```

## `ContextAction` (type)

```ts
export type ContextAction = "published" | "retained" | "removed"
```

## `ContextCard` (function)

```ts
ContextCard: ({ context, className }: ContextCardProps) => JSX.Element
```

## `ContextCardProps` (interface)

```ts
className: string | undefined
context: ContextProjectionData
```

## `ContextDisplayState` (interface)

```ts
detail: string
isRemoved: boolean
summary: string
title: string
```

## `ContextGroupCard` (function)

```ts
ContextGroupCard: ({ contexts, className }: ContextGroupCardProps) => JSX.Element | null
```

## `ContextGroupCardProps` (interface)

```ts
className: string | undefined
contexts: readonly ContextProjectionData[]
```

## `ContextGroupDisplayState` (interface)

```ts
count: number
summary: string
title: string
```

## `contextProjectionData` (function)

```ts
contextProjectionData: (fields: ContextProjectionFields) => ContextProjectionData | null
```

## `ContextProjectionData` (interface)

```ts
context_action: ContextAction
context_key: string
context_kind: string
context_name: string
context_order: number
context_revision: string
display_summary: string | null | undefined
display_title: string | null | undefined
sources: ContextSourceInfo[]
```

## `ContextProjectionFields` (interface)

```ts
context_action: ContextAction | null | undefined
context_key: string | null | undefined
context_kind: string | null | undefined
context_name: string | null | undefined
context_order: number | null | undefined
context_revision: string | null | undefined
display_summary: string | null | undefined
display_title: string | null | undefined
sources: ContextSourceInfo[] | null | undefined
```

## `ContextSourceInfo` (type)

```ts
export type ContextSourceInfo = Record<string, unknown>
```

## `createInitialSessionState` (function)

```ts
createInitialSessionState: (sessionId: string) => SessionState
```

## `CreateSessionRequest` (interface)

```ts
agent_runtime_id: string | null | undefined
biz_role_id: string | null | undefined
chat_group_id: string | null | undefined
compaction_ratio: number | null | undefined
daemon_id: string | null | undefined
disable_tools: string[] | null | undefined
enable_thinking: boolean | null | undefined
env: Record<string, string> | undefined
intent: string | undefined
memory_enabled: boolean | null | undefined
model: string | null | undefined
primary_skill_id: string | null | undefined
runtime_type: "sandbox" | "daemon" | "native" | null | undefined
session_solution_asset_id: string | null | undefined
solution_id: string | undefined
solution_ref: PublishedSolutionRef | undefined
solution_snapshot_session_id: string | undefined
template_id: TemplateId | undefined
```

## `createSocket` (function)

```ts
createSocket: (options: CreateSocketOptions) => TypedSocket
```

## `CreateSocketOptions` (interface)

```ts
baseUrl: string
path: string | undefined
token: string | (() => string | null | undefined) | undefined
transports: ("polling" | "websocket")[] | undefined
```

## `CurrentPlanPanel` (function)

```ts
CurrentPlanPanel: ({ messages, running, revealRevision, sessionId, className, }: { messages: ChatMessage[]; running?: boolean; revealRevision?: number; sessionId?: string; className?: string; }) => JSX.Element | null
```

## `DEFAULT_ALLOWED_TAGS` (const)

```ts
DEFAULT_ALLOWED_TAGS: AllowedTags
```

## `DEFAULT_REPLAY_SPEED` (const)

```ts
DEFAULT_REPLAY_SPEED: ReplaySpeed
```

## `EmbeddedChat` (interface)

```ts
attach: (label: string, data: unknown) => void
dispose: () => void
insertText: (text: string) => void
onCommand: (action: string, handler: CommandHandler) => () => void
send: (text: string) => void
```

## `EmbeddedChatOptions` (interface)

```ts
allowedOrigins: string[]
iframe: HTMLIFrameElement | undefined
```

## `EMPTY_PLATFORM_ENDPOINTS` (const)

```ts
EMPTY_PLATFORM_ENDPOINTS: PlatformEndpoints
```

## `EMPTY_SESSION_QUEUE` (const)

```ts
EMPTY_SESSION_QUEUE: SessionQueueSnapshot
```

## `ExchangeCodeParams` (interface)

```ts
clientOrigin: string
code: string
state: string
```

## `ExchangeCodeResult` (interface)

```ts
access_token: string
token_type: string
user: { id: string; username: string; display_name: string; avatar_url: string | null; }
```

## `ExistingSolutionRef` (interface)

```ts
bizRoleId: string | undefined
kind: "existing"
solutionId: string
```

## `ExternalAnchor` (function)

```ts
ExternalAnchor: ({ children, href, ...props }: AnchorProps) => JSX.Element
```

## `extractTextAttachments` (function)

```ts
extractTextAttachments: (content: MessageContent) => { cleanText: string; attachments: ParsedTextAttachment[]; contexts: ParsedTextContext[]; }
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

## `filterConnectorItems` (function)

```ts
filterConnectorItems: (items: PluginConnectorItem[], query: string) => PluginConnectorItem[]
```

## `FinalArtifact` (interface)

```ts
kind: "link" | "file"
label: string
target: string
```

## `FollowupInteractionEvent` (type)

```ts
export type FollowupInteractionEvent =
  | {
      type: "suggestions_shown"
      sessionId?: string
      assistantEntryId: string
      count: number
    }
  | {
      type: "suggestion_adopted"
      sessionId?: string
      assistantEntryId: string
      suggestionIndex: number
    }
  | {
      type: "artifact_shown"
      sessionId?: string
      assistantEntryId: string
      artifactIndex: number
      artifactKind: FinalArtifact["kind"]
    }
  | {
      type: "artifact_opened"
      sessionId?: string
      assistantEntryId: string
      artifactIndex: number
      artifactKind: FinalArtifact["kind"]
    }
  | {
      type: "artifact_download_started"
      sessionId?: string
      assistantEntryId: string
      artifactIndex: number
      artifactKind: "file"
    }
  | {
      type: "artifact_download_succeeded"
      sessionId?: string
      assistantEntryId: string
      artifactIndex: number
      artifactKind: "file"
```

## `getContextDisplayState` (function)

```ts
getContextDisplayState: (context: ContextProjectionData) => ContextDisplayState
```

## `getContextGroupDisplayState` (function)

```ts
getContextGroupDisplayState: (contexts: readonly ContextProjectionData[]) => ContextGroupDisplayState
```

## `getFileParts` (function)

```ts
getFileParts: (content: MessageContent) => FileContentPart[]
```

## `getImageParts` (function)

```ts
getImageParts: (content: MessageContent) => ImageUrlContentPart[]
```

## `getPlanUpdateDisplayState` (function)

```ts
getPlanUpdateDisplayState: (messages: ChatMessage[]) => PlanUpdateDisplayState
```

## `getTextContent` (function)

```ts
getTextContent: (content: MessageContent) => string
```

## `GlobalSearchConversationResult` (interface)

```ts
matched: "title" | "content"
session: SessionInfo
snippet: string
type: "conversation"
```

## `GlobalSearchFileResult` (interface)

```ts
matched: "name" | "path"
name: string
path: string
session: SessionInfo
snippet: string
type: "file"
```

## `GlobalSearchResult` (interface)

```ts
indexing: boolean
items: GlobalSearchResultItem[]
truncated: boolean
```

## `GlobalSearchResultItem` (type)

```ts
export type GlobalSearchResultItem =
  | GlobalSearchConversationResult
  | GlobalSearchFileResult
```

## `groupAdjacentContextRuns` (function)

```ts
groupAdjacentContextRuns: (kinds: readonly (string | null)[]) => readonly (readonly number[])[]
```

## `groupMessagesByLoop` (function)

```ts
groupMessagesByLoop: (messages: ChatMessage[]) => MessageGroup[]
```

## `hasChatRunEvent` (function)

```ts
hasChatRunEvent: (events: RawEvent[]) => boolean
```

## `HeadlessResource` (class)

```ts
run: { <T = unknown>(prompt: string, options: HeadlessRunOptions & { schema: JsonSchemaObject; }): Promise<T>; (prompt: string, options?: HeadlessRunOptions): Promise<string>; }
runInSession: { <T = unknown>(sessionId: string, prompt: string, options: HeadlessRunOptions & { schema: JsonSchemaObject; }): Promise<T>; (sessionId: string, prompt: string, options?: HeadlessRunOptions): Promise<string>; }
runWithSession: { <T = unknown>(prompt: string, options: HeadlessRunOptions & { schema: JsonSchemaObject; }): Promise<HeadlessRunInSessionResult<T>>; (prompt: string, options?: HeadlessRunOptions): Promise<HeadlessRunInSessionResult<string>>; }
```

## `HistoricalCommand` (interface)

```ts
action: string
deliveryId: string
payload: unknown
toolCallId: string | undefined
```

## `ImageUrlContentPart` (interface)

```ts
image_url: { url: string; source_path?: string; width?: number; height?: number; }
type: "image_url"
```

## `ImportSessionOptions` (interface)

```ts
solution_ref: PublishedSolutionRef | undefined
solution_snapshot_session_id: string | undefined
```

## `InboundAction` (type)

```ts
export type InboundAction = "addContext" | "appendInput" | "sendMessage"
```

## `InboundEnvelope` (interface)

```ts
action: InboundAction
direction: "host-to-agent"
payload: unknown
```

## `inferToolStatus` (function)

```ts
inferToolStatus: (resultStr: string) => "done" | "error" | "cancelled"
```

## `InlineToolUiCardEntry` (interface)

```ts
card: ToolUiCard
key: string
toolCallId: string
```

## `isAgentComputerCommand` (function)

```ts
isAgentComputerCommand: (command: string) => boolean
```

## `isAgentComputerToolCall` (function)

```ts
isAgentComputerToolCall: (argumentsJson: string | null | undefined) => boolean
```

## `isAppDevToolUiCard` (function)

```ts
isAppDevToolUiCard: (card: ToolUiCard, isAppDev: boolean) => boolean
```

## `isBackgroundWakeMessage` (function)

```ts
isBackgroundWakeMessage: (message: Pick<ChatMessage, "blocks">) => boolean
```

## `isCommandEnvelope` (function)

```ts
isCommandEnvelope: (value: unknown) => value is CommandEnvelope
```

## `isEntryGoneError` (function)

```ts
isEntryGoneError: (error: unknown) => boolean
```

## `isHiddenInternalMessage` (function)

```ts
isHiddenInternalMessage: (message: Pick<ChatMessage, "role" | "content">, options?: { includeLegacyForkContext?: boolean; }) => boolean
```

## `isInboundEnvelope` (function)

```ts
isInboundEnvelope: (value: unknown) => value is InboundEnvelope
```

## `isInternalStatusToolUiCard` (function)

```ts
isInternalStatusToolUiCard: (card: { title?: string | null; } | null) => boolean
```

## `isMcpAppData` (function)

```ts
isMcpAppData: (value: unknown) => value is McpAppData
```

## `isOomText` (function)

```ts
isOomText: (value: unknown) => boolean
```

## `isPlanUpdateTool` (function)

```ts
isPlanUpdateTool: (toolCall: Pick<ToolCallInfo, "name">) => boolean
```

## `isQueuePanelVisible` (function)

```ts
isQueuePanelVisible: (snapshot: Pick<SessionQueueSnapshot, "items" | "paused">, notice: string | null | undefined, editing?: boolean) => boolean
```

## `isSessionQueueSnapshot` (function)

```ts
isSessionQueueSnapshot: (value: unknown) => value is SessionQueueSnapshot
```

## `isToolUiCard` (function)

```ts
isToolUiCard: (value: unknown) => value is ToolUiCard
```

## `isWorkflowRunToolName` (function)

```ts
isWorkflowRunToolName: (name: string) => boolean
```

## `latestPostChatFollowup` (function)

```ts
latestPostChatFollowup: (turns: TurnProjection[]) => PostChatFollowup | null
```

## `latestUserSpeechEntryId` (function)

```ts
latestUserSpeechEntryId: (turns: TurnProjection[]) => string | null
```

## `LayoutType` (enum)

```ts
export enum LayoutType {
  Default = "default",
  SkillEditor = "skill-editor",
  SolutionEditor = "solution-editor",
  SolutionApp = "solution-app",
  Custom = "custom",
}
```

## `LinkSafetyConfig` (interface)

```ts
enabled: boolean
onLinkCheck: ((url: string) => Promise<boolean> | boolean) | undefined
renderModal: ((props: { isOpen: boolean; onClose: () => void; onConfirm: () => void; url: string; }) => ReactNode) | undefined
```

## `LiveRevisionState` (interface)

```ts
byTurnId: ReadonlyMap<string, number>
current: number
```

## `LlmAdvancedSettings` (interface)

```ts
apiKey: boolean | undefined
baseURL: boolean | undefined
model: boolean | undefined
storage: "local" | "memory" | undefined
storageKey: string | undefined
```

## `LlmChat` (function)

```ts
LlmChat: ({ classNames, renderers, slots, placeholder, theme, onReady, advanced, onOverrideChange, ...options }: LlmChatProps) => JSX.Element
```

## `LlmChatHandle` (interface)

```ts
insertText: (text: string) => void
reset: () => void
send: (text: string) => Promise<boolean>
```

## `LlmChatOptions` (interface)

```ts
apiKey: string | undefined
baseURL: string
extraBody: Record<string, unknown> | undefined
fetchImpl: { (input: RequestInfo | URL, init?: RequestInit): Promise<Response>; (input: string | URL | Request, init?: RequestInit): Promise<Response>; } | undefined
headers: Record<string, string> | undefined
historyTurns: number | undefined
maxToolRounds: number | undefined
model: string
onToolCall: ((call: LlmToolCall) => Promise<unknown>) | undefined
system: string | undefined
temperature: number | undefined
tools: ChatCompletionTool[] | undefined
```

## `LlmChatProps` (interface)

```ts
advanced: boolean | LlmAdvancedSettings | undefined
apiKey: string | undefined
baseURL: string
classNames: ChatViewClassNames | undefined
extraBody: Record<string, unknown> | undefined
fetchImpl: { (input: RequestInfo | URL, init?: RequestInit): Promise<Response>; (input: string | URL | Request, init?: RequestInit): Promise<Response>; } | undefined
headers: Record<string, string> | undefined
historyTurns: number | undefined
maxToolRounds: number | undefined
model: string
onOverrideChange: ((override: LlmOverride) => void) | undefined
onReady: ((handle: LlmChatHandle) => void) | undefined
onToolCall: ((call: LlmToolCall) => Promise<unknown>) | undefined
placeholder: string | undefined
renderers: ChatViewRenderers | undefined
slots: ChatViewSlots | undefined
system: string | undefined
temperature: number | undefined
theme: "light" | "dark" | undefined
tools: ChatCompletionTool[] | undefined
```

## `LlmOverride` (interface)

```ts
apiKey: string | undefined
baseURL: string | undefined
model: string | undefined
```

## `LlmResponseDone` (interface)

```ts
content: string | null | undefined
loop_name: string | undefined
reasoning: string | null | undefined
role: string
tool_calls: { id: string; function: { name: string; arguments: string; }; }[] | undefined
```

## `LlmToolCall` (interface)

```ts
arguments: string
id: string
name: string
```

## `loadPlatformEndpoints` (function)

```ts
loadPlatformEndpoints: (options?: LoadPlatformEndpointsOptions) => Promise<PlatformEndpoints>
```

## `LoadPlatformEndpointsOptions` (interface)

```ts
baseUrl: string | undefined
fetchImpl: { (input: RequestInfo | URL, init?: RequestInit): Promise<Response>; (input: string | URL | Request, init?: RequestInit): Promise<Response>; } | undefined
timeoutMs: number | undefined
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

## `MarkdownComponents` (type)

```ts
export type MarkdownComponents = {
  [Key in keyof JSX.IntrinsicElements]?: ComponentType<JSX.IntrinsicElements[Key]>
} & {
  [tagName: string]: ComponentType<Record<string, unknown>> | undefined
}
```

## `MarkdownContent` (function)

```ts
MarkdownContent: ({ children, className, mode, sessionId }: MarkdownContentProps) => JSX.Element
```

## `MarkdownContentProps` (interface)

```ts
children: string
className: string | undefined
mode: "streaming" | "static" | undefined
sessionId: string | undefined
```

## `MarkdownRenderer` (function)

```ts
MarkdownRenderer: ({ children, className, mode, allowedTags, components, rawHtmlPlugins, codeBlockOverrides, }: MarkdownRendererProps) => DetailedReactHTMLElement<{ className: string; }, HTMLElement>
```

## `MarkdownRendererProps` (interface)

```ts
allowedTags: AllowedTags | undefined
children: string
className: string | undefined
codeBlockOverrides: CodeBlockOverrides | undefined
components: MarkdownComponents | undefined
linkSafety: LinkSafetyConfig | undefined
mode: "streaming" | "static" | undefined
rawHtmlPlugins: RawHtmlPlugin[] | undefined
sessionId: string | undefined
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
toolInput: Record<string, unknown>
toolResult: Record<string, unknown>
```

## `McpAppCard` (function)

```ts
McpAppCard: ({ sessionId, sourceId, client: suppliedClient, onMessage: suppliedOnMessage }: { sessionId: string; sourceId: string; client?: BladeClient; onMessage?: (message: McpAppMessage) => void; }) => JSX.Element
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

## `McpAppMessage` (interface)

```ts
content: string
label: string
sessionId: string
sourceId: string
```

## `MemoryRef` (interface)

```ts
content_preview: string
id: number
skill_name: string | null | undefined
```

## `MemoryRefInfo` (interface)

```ts
content_preview: string
id: number
skill_name: string | null | undefined
```

## `MemoryRefsHint` (function)

```ts
MemoryRefsHint: ({ refs, className }: { refs: MemoryRefInfo[]; className?: string; }) => JSX.Element
```

## `mergeConnectorItems` (function)

```ts
mergeConnectorItems: (sessionPlugins: SessionPlugin[], catalog: PluginCatalogEntry[] | null) => PluginConnectorItem[]
```

## `MessageContent` (type)

```ts
export type MessageContent = string | MessageContentPart[]
```

## `MessageContentPart` (type)

```ts
export type MessageContentPart = TextContentPart | ImageUrlContentPart | FileContentPart
```

## `MessageImage` (const)

```ts
MessageImage: ForwardRefExoticComponent<MessageImageProps & RefAttributes<HTMLImageElement>>
```

## `MessageImageProps` (interface)

```ts
about: string | undefined
accessKey: string | undefined
alt: string | undefined
aria-activedescendant: string | undefined
aria-atomic: (boolean | "false" | "true") | undefined
aria-autocomplete: "none" | "inline" | "list" | "both" | undefined
aria-braillelabel: string | undefined
aria-brailleroledescription: string | undefined
aria-busy: (boolean | "false" | "true") | undefined
aria-checked: boolean | "false" | "true" | "mixed" | undefined
aria-colcount: number | undefined
aria-colindex: number | undefined
aria-colindextext: string | undefined
aria-colspan: number | undefined
aria-controls: string | undefined
aria-current: boolean | "false" | "true" | "location" | "time" | "date" | "page" | "step" | undefined
aria-describedby: string | undefined
aria-description: string | undefined
aria-details: string | undefined
aria-disabled: (boolean | "false" | "true") | undefined
aria-dropeffect: "link" | "none" | "copy" | "execute" | "move" | "popup" | undefined
aria-errormessage: string | undefined
aria-expanded: (boolean | "false" | "true") | undefined
aria-flowto: string | undefined
aria-grabbed: (boolean | "false" | "true") | undefined
aria-haspopup: boolean | "false" | "true" | "dialog" | "menu" | "listbox" | "tree" | "grid" | undefined
aria-hidden: (boolean | "false" | "true") | undefined
aria-invalid: boolean | "false" | "true" | "grammar" | "spelling" | undefined
aria-keyshortcuts: string | undefined
aria-label: string | undefined
aria-labelledby: string | undefined
aria-level: number | undefined
aria-live: "off" | "assertive" | "polite" | undefined
aria-modal: (boolean | "false" | "true") | undefined
aria-multiline: (boolean | "false" | "true") | undefined
aria-multiselectable: (boolean | "false" | "true") | undefined
aria-orientation: "horizontal" | "vertical" | undefined
aria-owns: string | undefined
aria-placeholder: string | undefined
aria-posinset: number | undefined
aria-pressed: boolean | "false" | "true" | "mixed" | undefined
aria-readonly: (boolean | "false" | "true") | undefined
aria-relevant: "text" | "additions" | "additions removals" | "additions text" | "all" | "removals" | "removals additions" | "removals text" | "text additions" | "text removals" | undefined
aria-required: (boolean | "false" | "true") | undefined
aria-roledescription: string | undefined
aria-rowcount: number | undefined
aria-rowindex: number | undefined
aria-rowindextext: string | undefined
aria-rowspan: number | undefined
aria-selected: (boolean | "false" | "true") | undefined
aria-setsize: number | undefined
aria-sort: "none" | "ascending" | "descending" | "other" | undefined
aria-valuemax: number | undefined
aria-valuemin: number | undefined
aria-valuenow: number | undefined
aria-valuetext: string | undefined
autoCapitalize: (string & {}) | "none" | "off" | "on" | "sentences" | "words" | "characters" | undefined
autoCorrect: string | undefined
autoFocus: boolean | undefined
autoSave: string | undefined
children: ReactNode
className: string | undefined
client: BladeClient | null | undefined
color: string | undefined
content: string | undefined
contentEditable: (boolean | "false" | "true") | "inherit" | "plaintext-only" | undefined
contextMenu: string | undefined
crossOrigin: "" | "anonymous" | "use-credentials" | undefined
dangerouslySetInnerHTML: { __html: string | TrustedHTML; } | undefined
datatype: string | undefined
decoding: "auto" | "async" | "sync" | undefined
defaultChecked: boolean | undefined
defaultValue: string | number | readonly string[] | undefined
dir: string | undefined
draggable: (boolean | "false" | "true") | undefined
enterKeyHint: "done" | "search" | "enter" | "go" | "next" | "previous" | "send" | undefined
exportparts: string | undefined
fetchPriority: "auto" | "high" | "low" | undefined
height: string | number | undefined
hidden: boolean | undefined
id: string | undefined
inert: boolean | undefined
inlist: any
inputMode: "search" | "text" | "email" | "numeric" | "url" | "none" | "tel" | "decimal" | undefined
is: string | undefined
itemID: string | undefined
itemProp: string | undefined
itemRef: string | undefined
itemScope: boolean | undefined
itemType: string | undefined
lang: string | undefined
loading: "eager" | "lazy" | undefined
nonce: string | undefined
onAbort: ReactEventHandler<HTMLImageElement> | undefined
onAbortCapture: ReactEventHandler<HTMLImageElement> | undefined
onAnimationEnd: AnimationEventHandler<HTMLImageElement> | undefined
onAnimationEndCapture: AnimationEventHandler<HTMLImageElement> | undefined
onAnimationIteration: AnimationEventHandler<HTMLImageElement> | undefined
onAnimationIterationCapture: AnimationEventHandler<HTMLImageElement> | undefined
onAnimationStart: AnimationEventHandler<HTMLImageElement> | undefined
onAnimationStartCapture: AnimationEventHandler<HTMLImageElement> | undefined
onAuxClick: MouseEventHandler<HTMLImageElement> | undefined
onAuxClickCapture: MouseEventHandler<HTMLImageElement> | undefined
onBeforeInput: InputEventHandler<HTMLImageElement> | undefined
onBeforeInputCapture: InputEventHandler<HTMLImageElement> | undefined
onBeforeToggle: ToggleEventHandler<HTMLImageElement> | undefined
onBlur: FocusEventHandler<HTMLImageElement> | undefined
onBlurCapture: FocusEventHandler<HTMLImageElement> | undefined
onCanPlay: ReactEventHandler<HTMLImageElement> | undefined
onCanPlayCapture: ReactEventHandler<HTMLImageElement> | undefined
onCanPlayThrough: ReactEventHandler<HTMLImageElement> | undefined
onCanPlayThroughCapture: ReactEventHandler<HTMLImageElement> | undefined
onChange: ChangeEventHandler<HTMLImageElement, Element> | undefined
onChangeCapture: ChangeEventHandler<HTMLImageElement, Element> | undefined
onClick: MouseEventHandler<HTMLImageElement> | undefined
onClickCapture: MouseEventHandler<HTMLImageElement> | undefined
onCompositionEnd: CompositionEventHandler<HTMLImageElement> | undefined
onCompositionEndCapture: CompositionEventHandler<HTMLImageElement> | undefined
onCompositionStart: CompositionEventHandler<HTMLImageElement> | undefined
onCompositionStartCapture: CompositionEventHandler<HTMLImageElement> | undefined
onCompositionUpdate: CompositionEventHandler<HTMLImageElement> | undefined
onCompositionUpdateCapture: CompositionEventHandler<HTMLImageElement> | undefined
onContextMenu: MouseEventHandler<HTMLImageElement> | undefined
onContextMenuCapture: MouseEventHandler<HTMLImageElement> | undefined
onCopy: ClipboardEventHandler<HTMLImageElement> | undefined
onCopyCapture: ClipboardEventHandler<HTMLImageElement> | undefined
onCut: ClipboardEventHandler<HTMLImageElement> | undefined
onCutCapture: ClipboardEventHandler<HTMLImageElement> | undefined
onDoubleClick: MouseEventHandler<HTMLImageElement> | undefined
onDoubleClickCapture: MouseEventHandler<HTMLImageElement> | undefined
onDrag: DragEventHandler<HTMLImageElement> | undefined
onDragCapture: DragEventHandler<HTMLImageElement> | undefined
onDragEnd: DragEventHandler<HTMLImageElement> | undefined
onDragEndCapture: DragEventHandler<HTMLImageElement> | undefined
onDragEnter: DragEventHandler<HTMLImageElement> | undefined
onDragEnterCapture: DragEventHandler<HTMLImageElement> | undefined
onDragExit: DragEventHandler<HTMLImageElement> | undefined
onDragExitCapture: DragEventHandler<HTMLImageElement> | undefined
onDragLeave: DragEventHandler<HTMLImageElement> | undefined
onDragLeaveCapture: DragEventHandler<HTMLImageElement> | undefined
onDragOver: DragEventHandler<HTMLImageElement> | undefined
onDragOverCapture: DragEventHandler<HTMLImageElement> | undefined
onDragStart: DragEventHandler<HTMLImageElement> | undefined
onDragStartCapture: DragEventHandler<HTMLImageElement> | undefined
onDrop: DragEventHandler<HTMLImageElement> | undefined
onDropCapture: DragEventHandler<HTMLImageElement> | undefined
onDurationChange: ReactEventHandler<HTMLImageElement> | undefined
onDurationChangeCapture: ReactEventHandler<HTMLImageElement> | undefined
onEmptied: ReactEventHandler<HTMLImageElement> | undefined
onEmptiedCapture: ReactEventHandler<HTMLImageElement> | undefined
onEncrypted: ReactEventHandler<HTMLImageElement> | undefined
onEncryptedCapture: ReactEventHandler<HTMLImageElement> | undefined
onEnded: ReactEventHandler<HTMLImageElement> | undefined
onEndedCapture: ReactEventHandler<HTMLImageElement> | undefined
onError: ReactEventHandler<HTMLImageElement> | undefined
onErrorCapture: ReactEventHandler<HTMLImageElement> | undefined
onFocus: FocusEventHandler<HTMLImageElement> | undefined
onFocusCapture: FocusEventHandler<HTMLImageElement> | undefined
onGotPointerCapture: PointerEventHandler<HTMLImageElement> | undefined
onGotPointerCaptureCapture: PointerEventHandler<HTMLImageElement> | undefined
onInput: InputEventHandler<HTMLImageElement> | undefined
onInputCapture: InputEventHandler<HTMLImageElement> | undefined
onInvalid: ReactEventHandler<HTMLImageElement> | undefined
onInvalidCapture: ReactEventHandler<HTMLImageElement> | undefined
onKeyDown: KeyboardEventHandler<HTMLImageElement> | undefined
onKeyDownCapture: KeyboardEventHandler<HTMLImageElement> | undefined
onKeyPress: KeyboardEventHandler<HTMLImageElement> | undefined
onKeyPressCapture: KeyboardEventHandler<HTMLImageElement> | undefined
onKeyUp: KeyboardEventHandler<HTMLImageElement> | undefined
onKeyUpCapture: KeyboardEventHandler<HTMLImageElement> | undefined
onLoad: ReactEventHandler<HTMLImageElement> | undefined
onLoadCapture: ReactEventHandler<HTMLImageElement> | undefined
onLoadedData: ReactEventHandler<HTMLImageElement> | undefined
onLoadedDataCapture: ReactEventHandler<HTMLImageElement> | undefined
onLoadedMetadata: ReactEventHandler<HTMLImageElement> | undefined
onLoadedMetadataCapture: ReactEventHandler<HTMLImageElement> | undefined
onLoadStart: ReactEventHandler<HTMLImageElement> | undefined
onLoadStartCapture: ReactEventHandler<HTMLImageElement> | undefined
onLostPointerCapture: PointerEventHandler<HTMLImageElement> | undefined
onLostPointerCaptureCapture: PointerEventHandler<HTMLImageElement> | undefined
onMouseDown: MouseEventHandler<HTMLImageElement> | undefined
onMouseDownCapture: MouseEventHandler<HTMLImageElement> | undefined
onMouseEnter: MouseEventHandler<HTMLImageElement> | undefined
onMouseLeave: MouseEventHandler<HTMLImageElement> | undefined
onMouseMove: MouseEventHandler<HTMLImageElement> | undefined
onMouseMoveCapture: MouseEventHandler<HTMLImageElement> | undefined
onMouseOut: MouseEventHandler<HTMLImageElement> | undefined
onMouseOutCapture: MouseEventHandler<HTMLImageElement> | undefined
onMouseOver: MouseEventHandler<HTMLImageElement> | undefined
onMouseOverCapture: MouseEventHandler<HTMLImageElement> | undefined
onMouseUp: MouseEventHandler<HTMLImageElement> | undefined
onMouseUpCapture: MouseEventHandler<HTMLImageElement> | undefined
onPaste: ClipboardEventHandler<HTMLImageElement> | undefined
onPasteCapture: ClipboardEventHandler<HTMLImageElement> | undefined
onPause: ReactEventHandler<HTMLImageElement> | undefined
onPauseCapture: ReactEventHandler<HTMLImageElement> | undefined
onPlay: ReactEventHandler<HTMLImageElement> | undefined
onPlayCapture: ReactEventHandler<HTMLImageElement> | undefined
onPlaying: ReactEventHandler<HTMLImageElement> | undefined
onPlayingCapture: ReactEventHandler<HTMLImageElement> | undefined
onPointerCancel: PointerEventHandler<HTMLImageElement> | undefined
onPointerCancelCapture: PointerEventHandler<HTMLImageElement> | undefined
onPointerDown: PointerEventHandler<HTMLImageElement> | undefined
onPointerDownCapture: PointerEventHandler<HTMLImageElement> | undefined
onPointerEnter: PointerEventHandler<HTMLImageElement> | undefined
onPointerLeave: PointerEventHandler<HTMLImageElement> | undefined
onPointerMove: PointerEventHandler<HTMLImageElement> | undefined
onPointerMoveCapture: PointerEventHandler<HTMLImageElement> | undefined
onPointerOut: PointerEventHandler<HTMLImageElement> | undefined
onPointerOutCapture: PointerEventHandler<HTMLImageElement> | undefined
onPointerOver: PointerEventHandler<HTMLImageElement> | undefined
onPointerOverCapture: PointerEventHandler<HTMLImageElement> | undefined
onPointerUp: PointerEventHandler<HTMLImageElement> | undefined
onPointerUpCapture: PointerEventHandler<HTMLImageElement> | undefined
onProgress: ReactEventHandler<HTMLImageElement> | undefined
onProgressCapture: ReactEventHandler<HTMLImageElement> | undefined
onRateChange: ReactEventHandler<HTMLImageElement> | undefined
onRateChangeCapture: ReactEventHandler<HTMLImageElement> | undefined
onReset: ReactEventHandler<HTMLImageElement> | undefined
onResetCapture: ReactEventHandler<HTMLImageElement> | undefined
onScroll: UIEventHandler<HTMLImageElement> | undefined
onScrollCapture: UIEventHandler<HTMLImageElement> | undefined
onScrollEnd: UIEventHandler<HTMLImageElement> | undefined
onScrollEndCapture: UIEventHandler<HTMLImageElement> | undefined
onSeeked: ReactEventHandler<HTMLImageElement> | undefined
onSeekedCapture: ReactEventHandler<HTMLImageElement> | undefined
onSeeking: ReactEventHandler<HTMLImageElement> | undefined
onSeekingCapture: ReactEventHandler<HTMLImageElement> | undefined
onSelect: ReactEventHandler<HTMLImageElement> | undefined
onSelectCapture: ReactEventHandler<HTMLImageElement> | undefined
onStalled: ReactEventHandler<HTMLImageElement> | undefined
onStalledCapture: ReactEventHandler<HTMLImageElement> | undefined
onSubmit: SubmitEventHandler<HTMLImageElement> | undefined
onSubmitCapture: SubmitEventHandler<HTMLImageElement> | undefined
onSuspend: ReactEventHandler<HTMLImageElement> | undefined
onSuspendCapture: ReactEventHandler<HTMLImageElement> | undefined
onTimeUpdate: ReactEventHandler<HTMLImageElement> | undefined
onTimeUpdateCapture: ReactEventHandler<HTMLImageElement> | undefined
onToggle: ToggleEventHandler<HTMLImageElement> | undefined
onTouchCancel: TouchEventHandler<HTMLImageElement> | undefined
onTouchCancelCapture: TouchEventHandler<HTMLImageElement> | undefined
onTouchEnd: TouchEventHandler<HTMLImageElement> | undefined
onTouchEndCapture: TouchEventHandler<HTMLImageElement> | undefined
onTouchMove: TouchEventHandler<HTMLImageElement> | undefined
onTouchMoveCapture: TouchEventHandler<HTMLImageElement> | undefined
onTouchStart: TouchEventHandler<HTMLImageElement> | undefined
onTouchStartCapture: TouchEventHandler<HTMLImageElement> | undefined
onTransitionCancel: TransitionEventHandler<HTMLImageElement> | undefined
onTransitionCancelCapture: TransitionEventHandler<HTMLImageElement> | undefined
onTransitionEnd: TransitionEventHandler<HTMLImageElement> | undefined
onTransitionEndCapture: TransitionEventHandler<HTMLImageElement> | undefined
onTransitionRun: TransitionEventHandler<HTMLImageElement> | undefined
onTransitionRunCapture: TransitionEventHandler<HTMLImageElement> | undefined
onTransitionStart: TransitionEventHandler<HTMLImageElement> | undefined
onTransitionStartCapture: TransitionEventHandler<HTMLImageElement> | undefined
onVolumeChange: ReactEventHandler<HTMLImageElement> | undefined
onVolumeChangeCapture: ReactEventHandler<HTMLImageElement> | undefined
onWaiting: ReactEventHandler<HTMLImageElement> | undefined
onWaitingCapture: ReactEventHandler<HTMLImageElement> | undefined
onWheel: WheelEventHandler<HTMLImageElement> | undefined
onWheelCapture: WheelEventHandler<HTMLImageElement> | undefined
original: boolean | undefined
part: string | undefined
popover: "" | "auto" | "manual" | "hint" | undefined
popoverTarget: string | undefined
popoverTargetAction: "toggle" | "show" | "hide" | undefined
prefix: string | undefined
property: string | undefined
radioGroup: string | undefined
referrerPolicy: HTMLAttributeReferrerPolicy | undefined
rel: string | undefined
resource: string | undefined
results: number | undefined
rev: string | undefined
role: AriaRole | undefined
security: string | undefined
sizes: string | undefined
slot: string | undefined
spellCheck: (boolean | "false" | "true") | undefined
src: string | undefined
srcSet: string | undefined
style: CSSProperties | undefined
suppressContentEditableWarning: boolean | undefined
suppressHydrationWarning: boolean | undefined
tabIndex: number | undefined
title: string | undefined
translate: "yes" | "no" | undefined
typeof: string | undefined
unselectable: "off" | "on" | undefined
useMap: string | undefined
vocab: string | undefined
width: string | number | undefined
```

## `ModeId` (type)

```ts
export type ModeId = "planning" | "executing"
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
id: string
label: string
serviceModelId: string | undefined
```

## `ModelsResource` (class)

```ts
list: () => Promise<ModelCatalog>
```

## `normalizeAdjacentUrlFormatting` (function)

```ts
normalizeAdjacentUrlFormatting: (value: string) => string
```

## `normalizeMessageContent` (function)

```ts
normalizeMessageContent: (content: unknown) => MessageContent
```

## `OOM_MESSAGE` (const)

```ts
OOM_MESSAGE: "沙盒内存使用超出限制，已自动重启。如果经常触发，可以联系管理员调整额度。"
```

## `PaginatedSessionsResult` (interface)

```ts
content_match_truncated: boolean | undefined
items: SessionInfo[]
limit: number
offset: number
total: number
```

## `parentForkToolCallIdFromTurn` (function)

```ts
parentForkToolCallIdFromTurn: (turn: TurnProjection) => string | null
```

## `ParsedTextAttachment` (interface)

```ts
name: string
uploadedPath: string | undefined
```

## `ParsedTextContext` (interface)

```ts
content: string
label: string
```

## `ParsedWhatIfPrompt` (interface)

```ts
fromStep: number | null
quotes: WhatIfQuote[]
userText: string
```

## `parsePlanUpdate` (function)

```ts
parsePlanUpdate: (argumentsJson: string) => PlanUpdateData | null
```

## `parseQueueAck` (function)

```ts
parseQueueAck: (response: unknown, fallbackSessionId: string) => QueueOperationResult
```

## `parseWhatIfPrompt` (function)

```ts
parseWhatIfPrompt: (text: string) => ParsedWhatIfPrompt | null
```

## `PatchEnvelope` (interface)

```ts
data: { turn?: TurnProjection; workspace_changed?: { tool_call_id?: string; tool_name?: string; workspace_path?: string; paths?: string[]; }; }
loop_id: string
patch_type: string
sequence: number
turn_id: string
```

## `PendingQuestionRef` (interface)

```ts
child_loop_name: string
child_tool_call_id: string
description: string | null | undefined
```

## `pickCurrentPlanStep` (function)

```ts
pickCurrentPlanStep: (plan: PlanUpdateData["plan"]) => PlanUpdateData["plan"][number] | null
```

## `PLAN_AUTO_COLLAPSE_MS` (const)

```ts
PLAN_AUTO_COLLAPSE_MS: 5000
```

## `PlanStepStatus` (type)

```ts
export type PlanStepStatus = "pending" | "in_progress" | "completed"
```

## `PlanUpdateBlock` (function)

```ts
PlanUpdateBlock: ({ toolCall, running, autoReveal, className, }: { toolCall: ToolCallInfo; running?: boolean; autoReveal?: boolean; className?: string; }) => JSX.Element | null
```

## `PlanUpdateData` (interface)

```ts
plan: { step: string; status: PlanStepStatus; }[]
```

## `PlanUpdateDisplayState` (interface)

```ts
current: ToolCallInfo | null
updating: boolean
```

## `PlanUpdateRendererProps` (interface)

```ts
plan: PlanUpdateData
running: boolean
sessionId: string | undefined
```

## `PlatformEndpoints` (interface)

```ts
services: Partial<Record<"agent" | "os" | "hub" | "oauth" | "llmGateway" | "gitea" | "tile", string>>
```

## `PlatformServiceName` (type)

```ts
export type PlatformServiceName = (typeof PLATFORM_SERVICE_NAMES)[number]
```

## `PluginCatalogEntry` (interface)

```ts
display_name: string | null
icon: string | null
installed: boolean
name: string
```

## `PluginConnectorItem` (interface)

```ts
active: boolean
config: SessionPluginConfigSummary | undefined
display_name: string | null
icon: string | null
iconSource: "account" | "session"
installed: boolean | null
name: string
projected: boolean
reason: string | null | undefined
status: string
```

## `PluginConnectorList` (function)

```ts
PluginConnectorList: ({ client, sessionId, items, inFlight, busy, mutationError, onToggle, onRetry, onEditConfig, configuring, onConfigSaved, onConfigClose, disabledReason, unavailableText, emptyText, draft, }: PluginConnectorListProps) => JSX.Element
```

## `PluginConnectorListProps` (interface)

```ts
busy: boolean
client: BladeClient
configuring: ConfiguringPlugin | null
disabledReason: string | null | undefined
draft: boolean | undefined
emptyText: string
inFlight: Record<string, true>
items: PluginConnectorItem[]
mutationError: boolean
onConfigClose: () => void
onConfigSaved: (state: SessionPluginConfigState) => void
onEditConfig: (item: PluginConnectorItem) => void
onRetry: (item: PluginConnectorItem) => void
onToggle: (item: PluginConnectorItem, next: boolean) => void
sessionId: string | null
unavailableText: string | null | undefined
```

## `PluginConnectorSelection` (interface)

```ts
displayName: string | null
icon: string | null
iconSource: "account" | "session"
name: string
```

## `PluginsResource` (class)

```ts
catalog: (init?: RequestInit) => Promise<{ plugins: PluginCatalogEntry[]; }>
fetchIcon: (name: string) => Promise<Blob>
iconUrl: (name: string) => string
```

## `PluginTriggerStack` (function)

```ts
PluginTriggerStack: ({ client, sessionId, summary, className }: PluginTriggerStackProps) => JSX.Element | null
```

## `PluginTriggerStackProps` (interface)

```ts
className: string | undefined
client: BladeClient
sessionId: string | null
summary: TriggerSummary
```

## `PollingBackoff` (class)

```ts
failed: (error: unknown) => void
reset: () => void
waitMs: () => number | false
```

## `PostChatFollowup` (interface)

```ts
assistant_entry_id: string
feedback_eligible: boolean
feedback_scope: "latest_result"
final_artifacts: FinalArtifact[] | undefined
recaption: string | undefined
suggestions: string[]
```

## `PreparedSolution` (interface)

```ts
assetId: string
bizRoleId: string | undefined
expiresAt: string
kind: "prepared"
roles: string[]
solutionId: string
```

## `PreparedSolutionAsset` (interface)

```ts
assetId: string
bizRoleId: string | undefined
kind: "prepared"
```

## `prependOlder` (function)

```ts
prependOlder: (current: TurnProjection[], page: TurnProjection[]) => TurnProjection[]
```

## `PreviewToolUiCardEntry` (interface)

```ts
blocks: ContentBlock[]
card: ToolUiCard
key: string
toolCall: ToolCallInfo
```

## `PrimarySkillParallelMode` (interface)

```ts
id: string
name: string
prompt_hint: string
```

## `PrimarySkillSnapshot` (interface)

```ts
captured_at: string
description: string
parallel_modes: PrimarySkillParallelMode[]
skill_id: string
stages: PrimarySkillStageSpec[]
title: string
version: number
```

## `PrimarySkillStageSpec` (interface)

```ts
id: string
name: string
steps: PrimarySkillStepSpec[]
```

## `PrimarySkillStepSpec` (interface)

```ts
label: string
n: number
```

## `ProvidersResponse` (interface)

```ts
password_enabled: boolean
providers: { name: string; authorize_url: string; }[]
```

## `PublishedSolutionRef` (type)

```ts
export type PublishedSolutionRef =
  | { source: "builtin"; name: string }
  | { source: "hub"; org: string; name: string }
```

## `QueueAck` (interface)

```ts
items: QueuedMessage[] | undefined
message: string | null | undefined
pause_reason: string | null | undefined
paused: boolean | undefined
revision: number | undefined
running: boolean | undefined
session_id: string | undefined
status: "error" | "ok" | "conflict" | "queued"
```

## `QueuedMessage` (interface)

```ts
content: string
created_at: string
error: string | undefined
id: string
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

## `queuedMessageStatusLabel` (function)

```ts
queuedMessageStatusLabel: (status: QueuedMessageStatus) => string
```

## `QueueOperationResult` (interface)

```ts
code: string | undefined
conflict: boolean
message: string | null
ok: boolean
snapshot: SessionQueueSnapshot | null
```

## `queuePauseReasonLabel` (function)

```ts
queuePauseReasonLabel: (reason: string | null | undefined) => string | null
```

## `RawEvent` (interface)

```ts
payload: Record<string, unknown>
type: string
```

## `RawHtmlPlugin` (type)

```ts
export type RawHtmlPlugin = (
  tagName: string,
  attributes: Record<string, string>,
) => Record<string, string>
```

## `reconcileHistoricalUserTurns` (function)

```ts
reconcileHistoricalUserTurns: (currentTurns: TurnProjection[], incomingTurns: TurnProjection[]) => TurnProjection[]
```

## `reconcileOptimisticUserTurns` (function)

```ts
reconcileOptimisticUserTurns: (currentTurns: TurnProjection[], incomingTurns: TurnProjection[]) => TurnProjection[]
```

## `replaceWindow` (function)

```ts
replaceWindow: (current: TurnProjection[], page: TurnProjection[], liveRevisionAtStart: number, liveRevisions: LiveRevisionState) => TurnProjection[]
```

## `ReplayBar` (function)

```ts
ReplayBar: ({ isReplay, speed, onSpeedChange, onExit, canControl, className, }: ReplayBarProps) => JSX.Element | null
```

## `ReplayBarProps` (interface)

```ts
canControl: boolean | undefined
className: string | undefined
isReplay: boolean
onExit: () => void
onSpeedChange: (speed: ReplaySpeed) => void
speed: ReplaySpeed
```

## `ReplayMismatch` (interface)

```ts
actualMessage: string
expectedMessage: string
resolve: (decision: "keep_replay" | "continue_replay") => void
```

## `ReplayMismatchPrompt` (function)

```ts
ReplayMismatchPrompt: ({ mismatch, className }: ReplayMismatchPromptProps) => JSX.Element | null
```

## `ReplayMismatchPromptProps` (interface)

```ts
className: string | undefined
mismatch: ReplayMismatch | null
```

## `ReplayPreview` (interface)

```ts
intent: string | null | undefined
reason: string | null | undefined
session_id: string
supported: boolean
```

## `ReplaySnapshot` (interface)

```ts
isReplay: boolean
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
next_source_entry_id: string | null | undefined
source_session_id: string | undefined
speed: ReplaySpeed | undefined
status: "replay" | "autonomous" | undefined
```

## `resolveServiceUrl` (function)

```ts
resolveServiceUrl: (endpoints: PlatformEndpoints, name: PlatformServiceName, path?: string) => string | null
```

## `resolveToolUiCardContent` (function)

```ts
resolveToolUiCardContent: (card: ToolUiCard) => { type: ToolUiCardContentType; content: string; } | null
```

## `ResultFeedback` (interface)

```ts
assistant_entry_id: string
created_at: string
helpful: boolean
project_id: string | null
reason: ResultFeedbackReason | null
session_id: string
surface: "unknown" | "chat" | "software_factory"
updated_at: string
```

## `ResultFeedbackReason` (type)

```ts
export type ResultFeedbackReason =
  | "not_solved"
  | "inaccurate"
  | "incomplete"
  | "needs_major_changes"
  | "too_slow"
  | "other"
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

## `RunTiming` (interface)

```ts
duration_ms: number | null | undefined
loop_id: string
run_id: string
scope: "chat" | "subagent"
started_at: string | null | undefined
status: "completed" | "paused" | "failed" | "cancelled" | "incomplete"
```

## `RunTrace` (interface)

```ts
configSnapshot: Record<string, unknown>
events: unknown[]
history: unknown[]
result: unknown
```

## `SDK_NAME` (const)

```ts
SDK_NAME: "agent-client"
```

## `SDK_VERSION` (const)

```ts
SDK_VERSION: string
```

## `selectionFromItem` (function)

```ts
selectionFromItem: (item: PluginConnectorItem) => PluginConnectorSelection
```

## `SendOptions` (interface)

```ts
askUserAnswer: Record<string, unknown> | undefined
kbIds: number[] | undefined
mode: string | undefined
model: string | undefined
queueWhenRunning: boolean | undefined
reasoningLevel: string | undefined
replayDecision: "keep_replay" | "continue_replay" | undefined
thinkingOverride: boolean | undefined
whatif: { from_step: number; quotes: Array<Record<string, unknown>>; deprecate_entry_ids: string[]; } | undefined
```

## `SessionBranchPicker` (function)

```ts
SessionBranchPicker: ({ tree, disabled, onCheckout, }: SessionBranchPickerProps) => JSX.Element | null
```

## `SessionBranchPickerProps` (interface)

```ts
disabled: boolean | undefined
onCheckout: (checkpointId: string, position: "before" | "turn_end") => Promise<void>
tree: { nodes: CheckpointNode[]; leaf_id: string | null; }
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
is_primary: boolean
label: string
last_seen_at: string | null | undefined
online: boolean
os: string | null | undefined
workspace: string | null | undefined
```

## `SessionComputerList` (interface)

```ts
computers: SessionComputer[]
```

## `SessionConfig` (interface)

```ts
compactionRatio: number | undefined
disableTools: string[] | undefined
enableThinking: boolean | undefined
env: Record<string, string> | undefined
memoryEnabled: boolean | undefined
model: string | undefined
```

## `SessionConnectOptions` (interface)

```ts
setup: ((session: AgentSession) => void) | undefined
```

## `SessionContextStats` (interface)

```ts
compaction_ratio: number
context_window: number
tokens_used: number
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
agent_runtime_id: string | null | undefined
ba_version: string | null | undefined
biz_role_id: string | null | undefined
bound_skill_id: string | null | undefined
chat_group_id: string | null | undefined
created_at: string
daemon_id: string | null | undefined
disable_tools: (string[] & string[]) | undefined
enable_thinking: boolean | null | undefined
env: Record<string, string> | undefined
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
pinned_at: string | null | undefined
plan_summary: string | null | undefined
ports: SessionPortMapping[] | undefined
preview_url: string | null | undefined
primary_skill_id: string | null | undefined
primary_skill_snapshot: PrimarySkillSnapshot | null | undefined
replay_state: ReplayState | null | undefined
runtime_type: string | null | undefined
sandbox_version: string | null | undefined
shared: boolean | undefined
solution: Solution | null | undefined
solution_id: string | null | undefined
solution_ref: PublishedSolutionRef | null | undefined
status: "completed" | "failed" | "interrupted" | "running" | "created" | "waiting_for_input"
template_id: TemplateId | null | undefined
updated_at: string
viewer_role: "owner" | "viewer" | undefined
workspace_path: string | null | undefined
```

## `SessionDetailSnapshot` (interface)

```ts
replay_state: ReplayState | null | undefined
runtime_type: string | null | undefined
status: "completed" | "failed" | "interrupted" | "running" | "created" | "waiting_for_input" | undefined
viewer_role: "owner" | "viewer" | undefined
```

## `SessionHistory` (interface)

```ts
active_branch: string | null
branches: string[]
nodes: HistoryNode[]
system_prompt_tokens: number | null | undefined
tokenizer_model: string | null | undefined
tools_tokens: number | null | undefined
```

## `SessionHub` (class)

```ts
configure: (options: Partial<SessionHubOptions>) => void
connect: (sessionId: string, options?: SessionConnectOptions) => Promise<AgentSession>
disconnect: () => void
disposeAll: () => void
ensureConnected: () => void
getConnection: () => ConnectionStatus
holdConnection: () => void
on: <K extends keyof SessionHubEvents>(name: K, handler: (event: SessionHubEvents[K]) => void) => () => void
onConnectionChange: (listener: (status: ConnectionStatus) => void) => () => void
peek: (sessionId: string) => AgentSession | undefined
reconnect: () => void
releaseConnection: (options?: { connect?: boolean; }) => void
setStreamTokens: (enabled: boolean) => void
watchStatus: (sessionId: string) => () => void
```

## `SessionHubEvents` (interface)

```ts
runEnded: { sessionId: string; status?: string; queued: boolean; replayed: boolean; chatRunId?: string; }
runError: { sessionId: string; message: string; code?: string; }
runStarted: { sessionId: string; }
sessionUpdated: { sessionId: string; data: Record<string, unknown>; }
```

## `SessionHubOptions` (interface)

```ts
fetchSessionInfo: ((sessionId: string, options: { fresh: boolean; }) => Promise<SessionDetailSnapshot>) | undefined
restoreHistoricalCommands: boolean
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
  "memory_enabled?": "boolean",
  "is_persistent?": "boolean",
  "initiator?": "'ui' | 'sdk' | 'unknown' | null",
  "is_headless?": "boolean",
  "viewer_role?": "'owner' | 'viewer'",
  "template_id?": "string | null",
  "model?": "string | null",
  "enable_thinking?": "boolean | null",
  "solution_id?": "string | null",
  "solution_ref?": "unknown",
  "biz_role_id?": "string | null",
  "solution?": "unknown",
  "plan_summary?": "string | null",
  "primary_skill_id?": "string | null",
  // ship-attack v2：后端 engine.set_bound_skill 写入的"绑定 skill id"。
  // 未绑定 / 非 ship-attack session 为 null。
  "bound_skill_id?": "string | null",
  "replay_state?": "unknown",
  "is_pinned?": "boolean",
  "pinned_at?": "string | null",
  "is_example?": "boolean",
  "ports?": "unknown",
  "disable_tools?": "string[]",
  "runtime_type?": "string | null",
  "daemon_id?": "string | null",
  "agent_runtime_id?": "string | null",
  "workspace_path?": "string | null",
  "ba_version?": "string | null",
  "sandbox_version?": "string | null",
  "chat_group_id?": "string | null",
  "match?": "unknown",
})
```

## `SessionMemoryToggle` (function)

```ts
SessionMemoryToggle: ({ sessionId, enabled, client: clientProp, disabled, label, className, labelClassName, inputClassName, onSaved, onError, }: SessionMemoryToggleProps) => JSX.Element
```

## `SessionMemoryToggleProps` (interface)

```ts
className: string | undefined
client: BladeClient | undefined
disabled: boolean | undefined
enabled: boolean
inputClassName: string | undefined
label: string | undefined
labelClassName: string | undefined
onError: ((error: unknown) => void) | undefined
onSaved: ((sessionId: string, enabled: boolean) => void) | undefined
sessionId: string
```

## `SessionPlugin` (interface)

```ts
active: boolean
config: SessionPluginConfigSummary | undefined
display_name: string | null | undefined
icon: string | null | undefined
installed: boolean | null
name: string
projected: boolean
projection_source: string | null | undefined
reason: string | null | undefined
status: string
```

## `SessionPluginActivation` (type)

```ts
export type SessionPluginActivation = Pick<SessionPlugin, "name" | "active" | "status" | "reason">
```

## `SessionPluginConfigDialog` (function)

```ts
SessionPluginConfigDialog: ({ client, sessionId, plugin, ...props }: SessionPluginConfigDialogProps) => JSX.Element
```

## `SessionPluginConfigDialogProps` (interface)

```ts
client: BladeClient
onClose: () => void
onSaved: ((state: SessionPluginConfigState) => void) | undefined
plugin: Pick<SessionPlugin, "name" | "display_name" | "icon">
sessionId: string
```

## `SessionPluginConfigDraft` (interface)

```ts
remove: string[]
set: SessionPluginConfigSet[]
```

## `SessionPluginConfigError` (interface)

```ts
message: string
path: string
```

## `SessionPluginConfigForm` (function)

```ts
SessionPluginConfigForm: ({ config, submitting, errors, failure, onSubmit, onCancel, }: SessionPluginConfigFormProps) => JSX.Element
```

## `SessionPluginConfigFormProps` (interface)

```ts
config: SessionPluginConfigState
errors: SessionPluginConfigError[]
failure: string | null
onCancel: () => void
onSubmit: (draft: SessionPluginConfigDraft) => void
submitting: boolean
```

## `SessionPluginConfigSet` (interface)

```ts
path: string
value: unknown
```

## `SessionPluginConfigState` (interface)

```ts
errors: SessionPluginConfigError[]
reason: string | null
revision: string | null
schema: Record<string, unknown> | null
state: SessionPluginConfigStateName
values: Record<string, unknown>
write_only: string[]
```

## `SessionPluginConfigStateName` (type)

```ts
export type SessionPluginConfigStateName = "not_required" | "required" | "configured" | "error"
```

## `SessionPluginConfigSummary` (type)

```ts
export type SessionPluginConfigSummary =
  | SessionPluginConfigStateName
  | "unchecked"
```

## `SessionPluginConfigUpdate` (interface)

```ts
expected_revision: string | null | undefined
remove: string[] | undefined
set: SessionPluginConfigSet[] | undefined
```

## `SessionPluginIcon` (function)

```ts
SessionPluginIcon: ({ client, sessionId, plugin, size, shape, className }: SessionPluginIconProps) => JSX.Element
```

## `SessionPluginIconProps` (interface)

```ts
className: string | undefined
client: BladeClient
plugin: Pick<SessionPlugin, "name" | "icon">
sessionId: string | null
shape: "circle" | "rounded" | undefined
size: number | undefined
```

## `sessionPluginLabel` (function)

```ts
sessionPluginLabel: (plugin: Pick<SessionPlugin, "name" | "display_name">) => string
```

## `SessionPluginLabelProps` (interface)

```ts
plugin: Pick<SessionPlugin, "name" | "display_name">
```

## `SessionPluginSelector` (function)

```ts
SessionPluginSelector: (props: SessionPluginSelectorProps) => JSX.Element
```

## `SessionPluginSelectorProps` (interface)

```ts
className: string | undefined
client: BladeClient
onChange: ((plugin: SessionPluginActivation) => void) | undefined
sessionId: string
side: "top" | "bottom" | undefined
```

## `SessionPortMapping` (interface)

```ts
container_port: number
host_port: number
```

## `SessionProfile` (interface)

```ts
compactionRatio: number | undefined
disableTools: string[] | undefined
enableThinking: boolean | undefined
env: Record<string, string> | undefined
memoryEnabled: boolean | undefined
model: string | undefined
solution: SolutionRef | undefined
```

## `SessionQueuePanel` (function)

```ts
SessionQueuePanel: ({ snapshot, canDeliver, pendingItemId, notice, onResume, onCancel, onEdit, onRequeue, onMove, onReorder, onDeliver, contentWidthClassName, rootClassName, onVisibleChange, mergesWithInputBelow: mergesWithInputBelowProp, }: SessionQueuePanelProps) => JSX.Element | null
```

## `SessionQueuePanelProps` (interface)

```ts
canDeliver: boolean
contentWidthClassName: string | undefined
mergesWithInputBelow: boolean | undefined
notice: string | null | undefined
onCancel: (item: QueuedMessage) => void
onDeliver: (item: QueuedMessage) => void
onEdit: (item: QueuedMessage, content: string) => boolean | undefined | Promise<boolean>
onMove: (item: QueuedMessage, delta: -1 | 1) => void
onReorder: (orderedIds: string[]) => void
onRequeue: ((content: string) => Promise<boolean>) | undefined
onResume: () => void
onVisibleChange: ((visible: boolean) => void) | undefined
pendingItemId: string | null | undefined
rootClassName: string | undefined
snapshot: SessionQueueSnapshot
```

## `SessionQueueSnapshot` (interface)

```ts
items: QueuedMessage[]
pause_reason: string | null
paused: boolean
revision: number
session_id: string
```

## `SessionSearchMatch` (interface)

```ts
field: "title" | "content"
snippet: { role: string; text: string; } | null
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
callMcpApp: (sessionId: string, sourceId: string, request: { request_id: string; name: string; arguments: Record<string, unknown>; }, init?: RequestInit) => Promise<{ response: Record<string, unknown>; replayed: boolean; }>
checkoutSession: (sessionId: string, checkpointId: string, position: "before" | "turn_end", mode?: "both" | "conversation" | "code", linear?: boolean) => Promise<{ id: string; content: string; position: string; mode?: string; files_restored?: boolean; linear?: boolean; }>
connect: (sessionId: string) => Promise<AgentSession>
copyFile: (sessionId: string, filePath: string) => Promise<{ path: string; }>
countFiles: (sessionId: string, dirPath?: string) => Promise<number>
create: (request?: CreateSessionRequest | SessionDefinition) => Promise<AgentSession>
createSession: (intent?: string, template_id?: TemplateId, primary_skill_id?: string | null) => Promise<{ session_id: string; }>
createSessionWithRequest: (request: CreateSessionRequest) => Promise<{ session_id: string; }>
createShare: (sessionId: string) => Promise<ShareLinkResult>
createWithProfile: (params: { intent: string; profile: SessionProfile; }) => Promise<{ session_id: string; }>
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
getSession: (sessionId: string, init?: RequestInit) => Promise<SessionDetail>
getSessionCheckpoints: (sessionId: string, init?: RequestInit) => Promise<{ nodes: CheckpointNode[]; leaf_id: string | null; }>
getSessionContextStats: (sessionId: string, init?: RequestInit) => Promise<SessionContextStats>
getSessionHistory: (sessionId: string, init?: RequestInit) => Promise<SessionHistory>
getSessionPluginConfig: (sessionId: string, name: string, init?: RequestInit) => Promise<{ plugin: string; config: SessionPluginConfigState; }>
getSessionTasks: (sessionId: string) => Promise<Task[]>
getSessionTurnCommands: (sessionId: string) => Promise<HistoricalCommand[]>
getSessionTurnIndex: (sessionId: string) => Promise<SessionTurnIndex>
getSessionTurns: (sessionId: string) => Promise<TurnProjection[]>
getSessionTurnsPage: (sessionId: string, options?: SessionTurnsQuery, init?: RequestInit) => Promise<SessionTurnsPage>
getSharedSession: (token: string) => Promise<TurnProjection[]>
importSession: (file: File, name?: string, solutionOverride?: string | null | ImportSessionOptions) => Promise<{ session_id: string; }>
listBackgroundTasks: (sessionId: string, init?: RequestInit) => Promise<BackgroundTask[]>
listDir: (sessionId: string, dirPath: string, showHidden?: boolean) => Promise<FileEntry[]>
listResultFeedback: (sessionId: string) => Promise<ResultFeedback[]>
listSessionPlugins: (sessionId: string, init?: RequestInit) => Promise<{ plugins: SessionPlugin[]; sync_version: number; sync_pending: boolean; }>
listSessions: (template_id_prefix?: string, solution_id?: string) => Promise<SessionInfo[]>
listSessionsPaginated: (params: { limit: number; offset: number; template_id_prefix?: string; solution_id?: string; solution_registry_id?: string; q?: string; chat_group_id?: string; }) => Promise<PaginatedSessionsResult>
listSessionsWithSkillData: () => Promise<SkillDevSession[]>
onMcpAppChanged: (sessionId: string, sourceId: string, listener: () => void) => () => void
pinSession: (sessionId: string, pinned: boolean) => Promise<SessionInfo>
prepareSessionPluginConfig: (sessionId: string, name: string, init?: RequestInit) => Promise<{ plugin: string; config: SessionPluginConfigState; }>
previewImport: (file: File) => Promise<ImportPreview>
probeSessionUrl: (sessionId: string, url: string) => Promise<{ reachable: boolean; requires_proxy: boolean; }>
putResultFeedback: (sessionId: string, assistantEntryId: string, feedback: { helpful: boolean; reason?: ResultFeedbackReason | null; }) => Promise<ResultFeedback>
renameFile: (sessionId: string, filePath: string, newName: string) => Promise<{ path: string; }>
revokeShare: (sessionId: string, token: string) => Promise<{ revoked: boolean; }>
rewindSession: (sessionId: string, checkpointId: string) => Promise<{ id: string; content: string; }>
searchOwnedContent: (params: { q: string; limit?: number; }) => Promise<GlobalSearchResult>
sessionPluginIconUrl: (sessionId: string, name: string) => string
setSessionEnv: (sessionId: string, env: Record<string, string>) => Promise<SessionDetail>
setSessionPluginActivation: (sessionId: string, name: string, active: boolean, init?: RequestInit) => Promise<{ plugin: SessionPluginActivation; sync_version: number; }>
shareFile: (sessionId: string, sourcePath: string, linkName?: string, shareFolder?: string) => Promise<{ path: string; target: string; }>
startReplaySession: (sourceSessionId: string, speed?: ReplaySpeed) => Promise<{ session_id: string; }>
stopBackgroundTask: (sessionId: string, taskId: string) => Promise<BackgroundTaskStopResult>
switchBranch: (sessionId: string, checkpointId: string) => Promise<{ id: string; leaf_id: string; }>
tokenizeMessages: (messages: Array<Record<string, unknown>>, options?: { model?: string; add_generation_prompt?: boolean; enable_thinking?: boolean | null; tools?: Array<Record<string, unknown>>; }) => Promise<TokenizeResult>
tokenizePrompt: (prompt: string, model?: string) => Promise<TokenizeResult>
updateMcpAppContext: (sessionId: string, sourceId: string, body: McpAppContextUpdate, init?: RequestInit) => Promise<{ status: "accepted"; revision: string; }>
updateReplaySession: (sessionId: string, payload: { speed?: ReplaySpeed; status?: "autonomous"; }) => Promise<{ replay_state: SessionInfo["replay_state"]; }>
updateSession: (sessionId: string, payload: { intent?: string; chat_group_id?: string | null; }) => Promise<SessionDetail>
updateSessionMemory: (sessionId: string, memoryEnabled: boolean) => Promise<{ memory_enabled: boolean; }>
updateSessionPluginConfig: (sessionId: string, name: string, update: SessionPluginConfigUpdate, init?: RequestInit) => Promise<{ plugin: string; config: SessionPluginConfigState; }>
updateSharing: (sessionId: string, shared: boolean) => Promise<{ shared: boolean; }>
uploadFiles: (sessionId: string, dirPath: string, files: FileList | File[] | UploadFileEntry[], options?: UploadFilesOptions) => Promise<{ uploaded: string[]; failed: string[]; results: Array<{ index: number; path?: string; error?: string; }>; }>
writeFile: (sessionId: string, filePath: string, content: string) => Promise<{ success: boolean; }>
```

## `SessionState` (interface)

```ts
activeCompaction: ActiveCompactionState | null
agentLoops: Record<string, AgentLoopInfo>
askAnswers: Record<string, AskUserAnswerData>
compactionPending: boolean
connection: ConnectionStatus
errorMessage: string | null
historyRevision: number
isStreaming: boolean
loadingOlder: boolean
messages: ChatMessage[]
mode: "planning" | "executing" | null
nextBefore: string | null
queue: SessionQueueSnapshot
replay: ReplaySnapshot | null
sessionId: string
status: "completed" | "failed" | "interrupted" | "running" | "created" | "waiting_for_input" | null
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

## `SessionStatusEvent` (interface)

```ts
session_id: string
status: string
```

## `sessionStatusFromChatEnd` (function)

```ts
sessionStatusFromChatEnd: (status: string | undefined) => SessionStatus
```

## `SessionTurnIndex` (interface)

```ts
items: SessionTurnIndexItem[]
sessionId: string
```

## `SessionTurnIndexItem` (interface)

```ts
createdAt: string | null
entryId: string
preview: string
```

## `SessionTurnsPage` (interface)

```ts
currentMode: "planning" | "executing"
nextBefore: string | null
turns: TurnProjection[]
```

## `SessionTurnsQuery` (interface)

```ts
before: string | undefined
fromEntryId: string | undefined
limit: number | undefined
```

## `ShareLinkResult` (interface)

```ts
expires_at: string | null
token: string
url: string
```

## `shouldApplySnapshot` (function)

```ts
shouldApplySnapshot: (current: SessionQueueSnapshot | undefined, next: SessionQueueSnapshot) => boolean
```

## `SiteVisitsResource` (class)

```ts
record: () => Promise<SiteVisitsSummary>
summary: () => Promise<SiteVisitsSummary>
```

## `SiteVisitsSummary` (interface)

```ts
as_of: string
date: string
timezone: string
today_pv: number
today_uv: number
total_pv: number
```

## `SkillDefinition` (interface)

```ts
files: SkillFile[]
name: string
```

## `SkillEditorTemplateId` (type)

```ts
export type SkillEditorTemplateId = "skill_editor"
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

## `Solution` (interface)

```ts
data: Record<string, unknown> | null | undefined
description: string | null | undefined
id: string
initial_message: string | null | undefined
initial_mode: string | null | undefined
layout: { available?: boolean; source_dir?: string; entry?: string; export?: string; } | null | undefined
layout_type: string
name: string
preview: { url: string; title?: string | null; } | null | undefined
roles: BizRole[] | null | undefined
source: string | null | undefined
ui_config: SolutionAppUiConfig | null | undefined
version: string
```

## `SolutionAppField` (type)

```ts
export type SolutionAppField =
  | {
      id: string
      kind: "textarea"
      label: string
      placeholder?: string
    }
  | {
      id: string
      kind: "file-upload"
      accept?: string[]
      categories?: Array<{
        label: string
        description: string
        color: string
      }>
    }
```

## `SolutionAppState` (interface)

```ts
meta: Record<string, { label: string; value: string; color?: string; }>
pipeline: { id: string; label: string; status: "done" | "active" | "pending" | "error"; }[]
```

## `SolutionAppUiConfig` (interface)

```ts
branding: { name: string; subtitle?: string; icon_text: string; icon_gradient?: string; }
create: { title: string; description?: string; submit_button: string; sections: Array<{ id: string; title: string; description?: string; fields: Array<SolutionAppField>; }>; }
list: { title: string; create_button: string; card?: { subtitle?: string; stats?: Array<{ label: string; value: string; color?: string; }>; }; }
```

## `SolutionDefinition` (type)

```ts
export type SolutionDefinition =
  | { id: string; role?: string }
  /** 自定义 Solution：文本文件路径均相对于 Solution 根目录。 */
  | { files: TextFile[]; role?: string }
```

## `SolutionRef` (type)

```ts
export type SolutionRef = ExistingSolutionRef | PreparedSolutionAsset
```

## `sortComputers` (function)

```ts
sortComputers: (computers: SessionComputer[]) => SessionComputer[]
```

## `stripSystemReminders` (function)

```ts
stripSystemReminders: (text: string) => string
```

## `SystemError` (interface)

```ts
message: string
```

## `Task` (type)

```ts
Task = type({
  id: "string",
  goal: "string",
  skills: "string[]",
  depends_on: "string[]",
  status: TaskStatus,
  result_summary: "string",
  number: "string",
})
```

## `TaskStatus` (type)

```ts
TaskStatus = type("'pending' | 'in_progress' | 'done' | 'failed' | 'skipped'")
```

## `TemplateId` (type)

```ts
export type TemplateId =
  | "default"
  | "skill_editor"
  // ship-attack v2：用户从 ship-attack 页面点"新建 session"创建的会话。
  // 后端 _maybe_bind_first_skill 只对此模板触发首次绑定。
  | "ship_attack"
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

## `ToolBridgeContent` (interface)

```ts
action: string
payload: unknown
```

## `ToolCallArgumentsDelta` (interface)

```ts
arguments_delta: string
function: { name: string; }
id: string
index: number
loop_name: string | undefined
```

## `ToolCallCreated` (interface)

```ts
function: { name: string; arguments: string; }
id: string
index: number
loop_name: string | undefined
```

## `ToolCallInfo` (interface)

```ts
arguments: string
display_name: string | null | undefined
duration_ms: number | null | undefined
id: string
name: string
pending_question_ref: PendingQuestionRef | null | undefined
result: unknown
status: "done" | "error" | "cancelled" | "awaiting_answer" | "pending" | undefined
```

## `ToolCallProjection` (interface)

```ts
arguments: string
display_name: string
duration_ms: number | null | undefined
id: string
pending_question_ref: PendingQuestionRef | null | undefined
ran_in_parallel: boolean | undefined
result: unknown
started_at: string | null | undefined
status: string
subagent_runs: RunTiming[] | undefined
tool_name: string
```

## `ToolCallRenderer` (type)

```ts
export type ToolCallRenderer = (info: ToolCallInfo) => ReactNode | null
```

## `ToolResultDelta` (interface)

```ts
content: string
loop_name: string | undefined
stream: "stdout" | "stderr" | undefined
tool_call_id: string
```

## `ToolResultDone` (interface)

```ts
content: string
function: { name: string; }
loop_name: string | undefined
tool_call_id: string
```

## `ToolUiCard` (interface)

```ts
archived: boolean | undefined
height: number
mcpApp: McpAppData | undefined
resourceHTML: string | undefined
resourceUri: string | undefined
resourceURI: string | undefined
sourcePath: string | undefined
target: "inline" | "preview"
title: string | undefined
```

## `ToolUiCardContentType` (type)

```ts
export type ToolUiCardContentType = "resource-html" | "resource-uri" | "resource-file"
```

## `ToolUiCardView` (function)

```ts
ToolUiCardView: ({ card, sessionId }: { card: ToolUiCard; sessionId?: string; }) => JSX.Element | null
```

## `toReplaySnapshot` (function)

```ts
toReplaySnapshot: (raw: ReplayState | null | undefined) => ReplaySnapshot | null
```

## `transformSlashCommand` (function)

```ts
transformSlashCommand: (skillName: string, rawInput: string, { local, installed }?: SkillMentionAvailability) => string
```

## `TRIGGER_ICON_LIMIT` (const)

```ts
TRIGGER_ICON_LIMIT: 3
```

## `triggerSummary` (function)

```ts
triggerSummary: (items: Array<Pick<PluginConnectorSelection, "name" | "displayName" | "icon" | "iconSource">>) => TriggerSummary
```

## `TriggerSummary` (interface)

```ts
overflow: number
total: number
visible: Pick<PluginConnectorSelection, "name" | "iconSource" | "icon" | "displayName">[]
```

## `TURN_NAV_HIGHLIGHT_CLASS` (const)

```ts
TURN_NAV_HIGHLIGHT_CLASS: "blade-turn-nav-flash"
```

## `TurnNavigationOptions` (interface)

```ts
beforeSeek: ((entryId: string) => void) | undefined
cancelPendingLocate: (() => void) | undefined
fallbackItems: TurnNavItem[] | undefined
getLoadedEntryElement: (entryId: string) => HTMLElement | null
isEntryLoaded: ((entryId: string) => boolean) | undefined
loadTurnIndex: (() => Promise<SessionTurnIndexItem[]>) | undefined
locateEntry: (entryId: string) => Promise<boolean>
reloadKey: string | number | null | undefined
revealEntry: ((entryId: string) => void) | undefined
rewriteKey: string | number | null | undefined
sessionId: string | null | undefined
```

## `TurnNavigationResult` (interface)

```ts
activeEntryId: string | null
error: string | null
failedEntryId: string | null
items: TurnNavItem[]
loadingEntryId: string | null
selectEntry: (entryId: string) => void
```

## `TurnNavigationSource` (interface)

```ts
cancelPendingLocate: (() => void) | undefined
fallbackItems: TurnNavItem[] | undefined
loadTurnIndex: (() => Promise<SessionTurnIndexItem[]>) | undefined
locateEntry: (entryId: string) => Promise<boolean>
reloadKey: string | number | null | undefined
rewriteKey: string | number | null | undefined
```

## `turnNavItemsFromMessages` (function)

```ts
turnNavItemsFromMessages: (messages: ChatMessage[]) => TurnNavItem[]
```

## `TurnNavRail` (function)

```ts
TurnNavRail: ({ items, activeTurnId, loadingTurnId, error, failedTurnId, onSelectTurn, }: TurnNavRailProps) => JSX.Element | null
```

## `TurnNavRailProps` (interface)

```ts
activeTurnId: string | null
error: string | null | undefined
failedTurnId: string | null | undefined
items: TurnNavItem[]
loadingTurnId: string | null | undefined
onSelectTurn: (entryId: string) => void
```

## `TurnProjection` (interface)

```ts
archived_count: number | null | undefined
archived_files: ArchivedFileInfo[] | null | undefined
archived_tool_calls: ArchivedToolCallInfo[] | null | undefined
blocks: ContentBlock[]
client_render_id: string | null | undefined
client_request_id: string | null | undefined
compaction_id: string | null | undefined
context_action: ContextAction | null | undefined
context_content: unknown
context_key: string | null | undefined
context_kind: string | null | undefined
context_name: string | null | undefined
context_order: number | null | undefined
context_revision: string | null | undefined
context_window: number | undefined
display_summary: string | null | undefined
display_title: string | null | undefined
duration_ms: number | null | undefined
error_message: string | null | undefined
failure_reason: string | null | undefined
fallback_applied: boolean | null | undefined
first_token_delivery_ms: number | null | undefined
first_token_ms: number | null | undefined
has_reported_timing: boolean | undefined
id: string
kind: "message" | "context" | "compaction" | undefined
loop_id: string
memory_refs: MemoryRef[] | null | undefined
model: string | null | undefined
parent_fork_tool_call_id: string | null | undefined
post_chat_followup: PostChatFollowup | null | undefined
role: "user" | "assistant" | "system"
saved_ratio: number | null | undefined
sequence: number
sources: ContextSourceInfo[] | null | undefined
started_at: string | null | undefined
status: "streaming" | "completed" | "paused" | "failed" | "interrupted"
stream_duration_ms: number | null | undefined
summary_full: string | null | undefined
summary_preview: string | null | undefined
tokens_after: number | null | undefined
tokens_before: number | null | undefined
tool_calls: ToolCallProjection[]
trigger: "auto" | "manual" | "forced_retry" | null | undefined
turn_id: string
usage: Record<string, unknown> | null | undefined
```

## `TypedSocket` (type)

```ts
export type TypedSocket = Socket<ServerToClientEvents, ClientToServerEvents>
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

## `upsertTurn` (function)

```ts
upsertTurn: (state: SessionState, turn: TurnProjection) => SessionState
```

## `useAgentSession` (function)

```ts
useAgentSession: (sessionId?: string, options?: UseAgentSessionOptions) => UseAgentSessionResult
```

## `UseAgentSessionOptions` (interface)

```ts
createOptions: CreateSessionRequest | undefined
onSessionConnected: ((session: AgentSession) => () => void) | undefined
onSessionCreated: ((sessionId: string) => void) | undefined
```

## `UseAgentSessionResult` (interface)

```ts
error: Error | null
session: AgentSession | null
state: SessionState | null
```

## `useBladeClient` (function)

```ts
useBladeClient: () => BladeClient
```

## `useLlmChat` (function)

```ts
useLlmChat: (options: LlmChatOptions) => UseLlmChatResult
```

## `UseLlmChatResult` (interface)

```ts
error: string | null
isStreaming: boolean
messages: ChatMessage[]
reset: () => void
send: (text: string) => Promise<boolean>
stop: () => void
```

## `useMessagePin` (function)

```ts
useMessagePin: ({ targetKey, pinTarget, isStreaming, layoutKey, getScrollElement, getContentElement, getTargetElement, getTargetScrollTop, getSpacerHeight, setSpacerHeight, stopAutoScroll, scrollToBottom, margin, }: UseMessagePinOptions) => { release: () => void; isActive: () => boolean; }
```

## `UseMessagePinOptions` (interface)

```ts
getContentElement: (() => HTMLElement | null) | undefined
getScrollElement: () => HTMLElement | null
getSpacerHeight: () => number
getTargetElement: () => HTMLElement | null
getTargetScrollTop: ((scroll: HTMLElement) => number | null) | undefined
isStreaming: boolean | undefined
layoutKey: string | undefined
margin: number | undefined
pinTarget: boolean
scrollToBottom: () => void
setSpacerHeight: (height: number) => void
stopAutoScroll: () => void
targetKey: string | null
```

## `useReplay` (function)

```ts
useReplay: (session: AgentSession | null) => UseReplayResult
```

## `UseReplayResult` (interface)

```ts
canControl: boolean
canReplay: boolean
error: Error | null
exitToAutonomous: () => Promise<void>
isReplay: boolean
isStarting: boolean
mismatch: ReplayMismatch | null
setSpeed: (speed: ReplaySpeed) => Promise<void>
speed: ReplaySpeed
startReplay: (speed?: ReplaySpeed) => Promise<string>
unsupportedReason: string | null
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

## `UserMessageRendererProps` (interface)

```ts
message: ChatMessage
```

## `useSessionPluginActivation` (function)

```ts
useSessionPluginActivation: ({ client, sessionId, onChange, }: { client: BladeClient; sessionId: string; onChange?: (plugin: SessionPluginActivation) => void; }) => UseSessionPluginActivationResult
```

## `UseSessionPluginActivationResult` (interface)

```ts
busy: boolean
configuring: ConfiguringPlugin | null
editConfig: (item: PluginConnectorItem) => void
inFlight: Record<string, true>
items: PluginConnectorItem[]
listError: boolean
loading: boolean
mutationError: boolean
onConfigClose: () => void
onConfigSaved: (state: SessionPluginConfigState) => void
reload: () => void
retry: (item: PluginConnectorItem) => void
toggle: (item: PluginConnectorItem, next: boolean) => void
```

## `useTurnNavigation` (function)

```ts
useTurnNavigation: ({ sessionId, getLoadedEntryElement, isEntryLoaded, locateEntry, cancelPendingLocate, loadTurnIndex, fallbackItems, revealEntry, beforeSeek, reloadKey, rewriteKey, }: TurnNavigationOptions) => TurnNavigationResult
```

## `useTypewriterReveal` (function)

```ts
useTypewriterReveal: (targetText: string, isLive: boolean, resetKey: string | null) => UseTypewriterRevealResult
```

## `UseTypewriterRevealResult` (interface)

```ts
displayedText: string
flushNow: () => void
isRevealing: boolean
```

## `WhatIfQuote` (interface)

```ts
label: string
snapshot: string
stepNumber: number | null
```

## `WhatIfUserBubble` (function)

```ts
WhatIfUserBubble: ({ parsed, onQuoteClick }: WhatIfUserBubbleProps) => JSX.Element
```

## `WhatIfUserBubbleProps` (interface)

```ts
onQuoteClick: ((stepNumber: number) => void) | undefined
parsed: ParsedWhatIfPrompt
```

## `withTurns` (function)

```ts
withTurns: (state: SessionState, turns: TurnProjection[]) => SessionState
```

## `workflowEntriesFromOutput` (function)

```ts
workflowEntriesFromOutput: (output: string) => WorkflowRunEntry[]
```

## `workflowNameFromArguments` (function)

```ts
workflowNameFromArguments: (argumentsJson: string) => string
```

## `WorkflowRunEntry` (type)

```ts
export type WorkflowRunEntry =
  | { kind: "step"; stepId: string; desc: string; stepKind: string }
  | { kind: "log"; text: string }
```

## `WorkflowRunState` (interface)

```ts
entries: WorkflowRunEntry[]
name: string
status: "running" | "done" | "error" | "cancelled"
toolCallId: string
```

