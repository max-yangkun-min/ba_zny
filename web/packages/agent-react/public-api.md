# @blade-hq/agent-react 公共 API 报告

> 本文件由 `scripts/public-api-report.mjs` 生成，请勿手改。
> 公共面变更时重新生成本报告，并同步更新 README 对应章节——CI 会校验两者。

共 64 个公开声明。

## `AskUserQuestionData` (interface)

```ts
questions: AskUserQuestionItem[]
source_loop: { loop_name: string; description: string; } | null | undefined
```

## `AskUserQuestionRendererProps` (interface)

```ts
answerData: AskUserAnswerData | undefined
answered: boolean
data: AskUserQuestionData
onAnswer: AskUserAnswerHandler | undefined
sessionStatus: string
toolCallId: string
```

## `AssistantTextRendererProps` (interface)

```ts
compact: boolean
message: ChatMessage
sessionId: string | undefined
streaming: boolean
```

## `BladeHost` (interface)

```ts
listSkills: ((context: { sessionId?: string; }) => Promise<HostCatalogItem[]>) | undefined
openPreview: ((target: { sessionId: string; url?: string; port?: number; }) => void | Promise<void>) | undefined
openProject: ((projectId: string) => void) | undefined
openSession: ((sessionId: string) => void) | undefined
openWorkspaceFile: ((target: { sessionId: string; path: string; line?: number; name?: string; }) => void | Promise<void>) | undefined
resolveSkillName: ((skillId: string) => string | undefined) | undefined
uploadAttachments: ((files: File[], context: { sessionId?: string; }) => Promise<HostAttachment[]>) | undefined
```

## `BladeProvider` (function)

```ts
BladeProvider: ({ client, host, children }: BladeProviderProps) => JSX.Element
```

## `BladeProviderProps` (interface)

```ts
children: ReactNode
client: BladeClient
host: BladeHost | undefined
```

## `CaseDemoEvent` (interface)

```ts
content: string
role: "user" | "assistant"
step: string | undefined
```

## `CaseDemoPlayer` (function)

```ts
CaseDemoPlayer: ({ events }: CaseDemoPlayerProps) => JSX.Element
```

## `CaseDemoPlayerProps` (interface)

```ts
events: readonly CaseDemoEvent[]
```

## `ChatCompletionTool` (interface)

```ts
function: { name: string; description?: string; parameters?: Record<string, unknown>; }
type: "function"
```

## `ChatView` (function)

```ts
ChatView: (props: ChatViewProps) => JSX.Element
```

## `ChatViewClassNames` (type)

```ts
export type ChatViewClassNames = Partial<{
  root: string
  viewerBanner: string
  messageListRoot: string
  messageListViewport: string
  messageListContent: string
  messageListInner: string
  emptyState: string
  userMessage: string
  errorMessage: string
  assistantTurn: string
  assistantText: string
  toolCall: string
  chatInputRoot: string
  chatInputInner: string
  /**
   * 队列面板根节点。软件工厂把输入框根节点的左右内边距改成了 px-10! / px-2!，
   * 面板必须跟着同一个值，否则两者相接的那条缝上会一边宽一边窄。在这里重设
   * `--blade-chat-queue-gutter` 即可（面板默认值对应 px-5）。
   */
  queuePanelRoot: string
  skillStatusBarRoot: string
  skillStatusBarInner: string
}>
```

## `ChatViewProps` (interface)

```ts
classNames: Partial<{ root: string; viewerBanner: string; messageListRoot: string; messageListViewport: string; messageListContent: string; messageListInner: string; emptyState: string; userMessage: string; errorMessage: string; assistantTurn: string; assistantText: string; toolCall: string; chatInputRoot: string; chatInputInner: string; queuePanelRoot: string; skillStatusBarRoot: string; skillStatusBarInner: string; }> | undefined
commands: Record<string, (data: unknown) => void> | undefined
connectorSections: Partial<Record<"plugins" | "computers" | "accounts", boolean>> | undefined
createOptions: CreateSessionRequest | undefined
llm: (LlmChatOptions & { advanced?: boolean | LlmAdvancedSettings; onOverrideChange?: (override: LlmOverride) => void; }) | undefined
mode: "agent" | "llm" | undefined
onFollowupInteraction: ((event: FollowupInteractionEvent) => void) | undefined
onLlmReady: ((handle: LlmChatHandle) => void) | undefined
onSessionCreated: ((sessionId: string) => void) | undefined
onSessionReady: ((session: AgentSession) => void) | undefined
placeholder: string | undefined
planAgentActions: ((sessionId: string) => PlanAgentActions | undefined) | undefined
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
tool: Record<string, ComponentType<ToolRendererProps>> | undefined
toolCall: ToolCallRenderer | undefined
userMessage: ((props: UserMessageRendererProps) => ReactNode | null) | undefined
```

## `ChatViewSlots` (interface)

```ts
emptyState: ReactNode
footer: ReactNode
header: ReactNode
```

## `ComposerAction` (interface)

```ts
icon: ReactNode
id: string
index: number | undefined
onSelect: () => void
region: "direct" | "more"
title: string
```

## `ComposerControl` (type)

```ts
export type ComposerControl = "upload" | "reference" | "voice" | "model" | "mode" | "workspace"
```

## `ComposerControlPresentation` (interface)

```ts
icon: ReactNode
label: string | undefined
```

## `ComposerPlacement` (interface)

```ts
direct: ComposerControl[]
extra: ComposerAction[] | undefined
more: ComposerControl[]
presentation: Partial<Record<ComposerControl, ComposerControlPresentation>> | undefined
```

## `ConfigConnection` (function)

```ts
ConfigConnection: ({ detail, status, account, verifiedAt, busy, connection, editDescription, onEdit, onDisconnect, onVerify, diagnostics }: { detail: ConnectorDetailOptions; status: string; account?: string; verifiedAt?: string; busy?: boolean; connection?: ReactNode; editDescription?: string; onEdit: () => unknown; onDisconnect: () => Promise<unknown>; onVerify?: () => Promise<unknown>; diagnostics?: ReactNode; }) => JSX.Element
```

## `ConnectorConnection` (function)

```ts
ConnectorConnection: ({ type, ...props }: React.ComponentProps<typeof DeviceConnection> & { type: "device" | "managed"; }) => JSX.Element
```

## `ConnectorDetail` (function)

```ts
ConnectorDetail: ({ title, icon, account, status, statusLabel, connected, busy, actions, notice, noticeTitle, noticeCollapsedTitle, noticeStorageKey, connection, tabs, children }: { title: string; icon?: ReactNode; account?: string; status: "connected" | "attention" | "disconnected"; statusLabel?: string; connected: boolean; busy?: boolean; actions?: ConnectorDetailAction[]; notice?: ReactNode; noticeTitle?: string; noticeCollapsedTitle?: string; noticeStorageKey?: string; connection?: ReactNode; tabs?: Array<{ id: string; label: string; content: ReactNode; }>; children?: ReactNode; }) => JSX.Element
```

## `ConnectorDetailAction` (interface)

```ts
confirmation: { title: string; description: string; } | undefined
danger: boolean | undefined
description: string | undefined
disabled: boolean | undefined
id: string
label: string
page: ReactNode
run: (() => unknown) | undefined
```

## `ConnectorDetailOptions` (interface)

```ts
actions: ConnectorDetailAction[] | undefined
icon: ReactNode
name: string | undefined
onOpenPush: (() => void) | undefined
preferences: ReactNode
pushFrequency: ReactNode
rules: ReactNode
title: string
```

## `ConnectorRulesPanel` (function)

```ts
ConnectorRulesPanel: ({ read, update, onCountChange, refresh, className, compact }: { compact?: boolean; read: () => Promise<ConnectorRules>; update: (set: Record<string, ConnectorRuleValue>) => Promise<ConnectorRules>; onCountChange?: (count: number, operations?: number) => void; refresh?: number; className?: string; }) => JSX.Element
```

## `ConnectorSections` (type)

```ts
export type ConnectorSections = Partial<Record<"plugins" | "computers" | "accounts", boolean>>
```

## `DeviceConnection` (function)

```ts
DeviceConnection: ({ read, act, diagnostics, onChanged, bindDelivery, onDisable, initialPage, authorizationCapabilities, autoAuthorize, detail, authorizationDescription, onAuthorizationDismiss }: { detail?: ConnectorDetailOptions; read: () => Promise<ConnectorAuthorization>; act: (action: ConnectorAuthorizationAction, options?: ConnectorAuthorizationOptions) => Promise<ConnectorAuthorization>; plan?: (capabilities: string[]) => Promise<ConnectorAuthorizationPlan>; diagnostics?: () => Promise<ConnectorDiagnostics>; onChanged: () => Promise<unknown>; bindDelivery?: boolean; onDisable?: () => Promise<unknown>; initialPage?: "connection" | "manage"; authorizationCapabilities?: string[]; authorizationDescription?: string; onAuthorizationDismiss?: () => void; autoAuthorize?: boolean; }) => JSX.Element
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

## `HostAttachment` (interface)

```ts
mimeType: string | undefined
name: string
path: string | undefined
size: number | undefined
url: string | undefined
```

## `HostCatalogItem` (interface)

```ts
description: string | undefined
id: string
name: string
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
fetchImpl: typeof fetch | undefined
headers: Record<string, string> | undefined
historyTurns: number | undefined
maxToolRounds: number | undefined
model: string
onToolCall: ((call: LlmToolCall) => Promise<unknown>) | undefined
system: string | undefined
temperature: number | undefined
tools: ChatCompletionTool[] | undefined
```

## `LlmToolCall` (interface)

```ts
arguments: string
id: string
name: string
```

## `MarkdownContent` (function)

```ts
MarkdownContent: ({ allowedTags, baseFilePath, children, citations, components, controls: _controls, mode, sessionId, ...props }: MarkdownContentProps) => JSX.Element
```

## `MarkdownContentProps` (type)

```ts
export type MarkdownContentProps = MarkdownRendererProps & {
  /** 当提供时，markdown 中相对路径的 <img> src 会解析为 session 工作区文件 URL */
  sessionId?: string
  /** 文件预览传入工作区相对路径；聊天消息不传时仍按工作区根目录解析。 */
  baseFilePath?: string
  /** 本轮里真实检索到的引用证据（见 `lib/citations.ts`）。提供时，文本里能对上号的
   * `[n]` 会渲染成可 hover 预览/点击跳转原文的角标；查不到证据的 `[n]` 原样是纯文本。 */
  citations?: Record<number, CitationEntry> | null
  /** 历史遗留 prop：streamdown 自己的代码块内置控件开关。`components.pre`/
   * `components.code` 一旦被覆盖（这里始终覆盖），streamdown 对应的默认控件
   * 本来就不会渲染，这个开关从未真正生效过——迁移后继续接受但不使用，
   * 避免所有既有调用点都要跟着改。 */
  controls?: boolean | { table?: boolean; code?: boolean; mermaid?: boolean }
}
```

## `McpAppCard` (const)

```ts
McpAppCard: LazyExoticComponent<ComponentType<McpAppCardProps>>
```

## `McpAppCardProps` (interface)

```ts
client: BladeClient | undefined
onMessage: ((message: McpAppMessage) => void) | undefined
sessionId: string | undefined
sourceId: string
transport: McpAppTransport | undefined
```

## `McpAppMessage` (interface)

```ts
content: string
label: string
sessionId: string
sourceId: string
```

## `McpAppTransport` (interface)

```ts
callTool: (body: McpAppCallRequest, options?: { signal?: AbortSignal; }) => Promise<McpAppCallResponse>
getArchive: (options?: { signal?: AbortSignal; }) => Promise<McpAppArchive>
getContext: ((options?: { signal?: AbortSignal; }) => Promise<McpAppContextState | null>) | undefined
subscribeChanged: ((listener: () => void) => () => void) | undefined
updateContext: ((body: McpAppContextUpdate, options?: { signal?: AbortSignal; }) => Promise<{ revision: string; }>) | undefined
```

## `PlanAgentActions` (interface)

```ts
findExecution: ((ref: PlanAgentRef) => PlanAgentExecution | undefined) | undefined
openExecution: ((execution: PlanAgentExecution) => void) | undefined
```

## `PlanAgentExecution` (interface)

```ts
agent: string
child_session_id: string
execution_id: string
request_id: string | undefined
status: string
```

## `PlanStepStatus` (type)

```ts
export type PlanStepStatus = "pending" | "in_progress" | "completed"
```

## `PlanUpdateData` (interface)

```ts
plan: { step: string; status: PlanStepStatus; }[]
```

## `PlanUpdateRendererProps` (interface)

```ts
plan: PlanUpdateData
running: boolean
sessionId: string | undefined
```

## `ReplayBar` (function)

```ts
ReplayBar: ({ isReplay, speed, onSpeedChange, onExit, canControl, className, settings, onSettingsChange, onHint, onNext, onToolAction, }: ReplayBarProps) => JSX.Element | null
```

## `ReplayBarProps` (interface)

```ts
canControl: boolean | undefined
className: string | undefined
isReplay: boolean
onExit: () => void
onHint: ((hint: string) => void) | undefined
onNext: ((hint: string) => void) | undefined
onSettingsChange: ((settings: ReplaySettings) => void) | undefined
onSpeedChange: (speed: ReplaySpeed) => void
onToolAction: ((action: ReplayToolAction) => Promise<void>) | undefined
settings: ReplayState | undefined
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

## `selectPlanPresentation` (function)

```ts
selectPlanPresentation: (plan: PlanDocument) => "compact-bar" | "graph"
```

## `ToolCallRenderer` (type)

```ts
export type ToolCallRenderer = (info: ToolCallInfo) => ReactNode | null
```

## `ToolRendererProps` (interface)

```ts
sessionId: string | undefined
toolCall: ToolCallInfo
```

## `TopicAssetSubmitDialog` (function)

```ts
TopicAssetSubmitDialog: ({ sessionId, topicId, path, onClose, onSubmitted }: TopicAssetSubmitDialogProps) => JSX.Element
```

## `TopicAssetSubmitDialogProps` (interface)

```ts
onClose: () => void
onSubmitted: (() => void) | undefined
path: string
sessionId: string
topicId: string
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

## `useCapabilities` (function)

```ts
useCapabilities: (client: BladeClient) => CapabilitySnapshot | null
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

## `UserMessageRendererProps` (interface)

```ts
message: ChatMessage
```

## `UserMessageText` (function)

```ts
UserMessageText: ({ text, skillRefs, resolveSkillName, renderText, }: { text: string; skillRefs?: readonly SkillRef[]; resolveSkillName?: (skillId: string) => string | undefined; renderText: (body: string) => ReactNode; }) => JSX.Element
```

## `useTopicAssetSubmissionAccess` (function)

```ts
useTopicAssetSubmissionAccess: (sessionId: string | null) => { data: ChatGroup | null | undefined; error: Error | null; }
```

