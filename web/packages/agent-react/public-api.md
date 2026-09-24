# @blade-hq/agent-react 公共 API 报告

> 本文件由 `scripts/public-api-report.mjs` 生成，请勿手改。
> 公共面变更时重新生成本报告，并同步更新 README 对应章节——CI 会校验两者。

共 36 个公开声明。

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

## `AssistantTextRendererProps` (interface)

```ts
compact: boolean
message: ChatMessage
sessionId: string | undefined
streaming: boolean
```

## `BladeHost` (interface)

```ts
listKnowledgeBases: ((context: { sessionId?: string; }) => Promise<HostCatalogItem[]>) | undefined
listSkills: ((context: { sessionId?: string; }) => Promise<HostCatalogItem[]>) | undefined
openPreview: ((target: { sessionId: string; url?: string; port?: number; }) => void) | undefined
openProject: ((projectId: string) => void) | undefined
openSession: ((sessionId: string) => void) | undefined
openWorkspaceFile: ((target: { sessionId: string; path: string; line?: number; }) => void) | undefined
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

## `ChatCompletionTool` (interface)

```ts
function: { name: string; description?: string; parameters?: Record<string, unknown>; }
type: "function"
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

## `LlmToolCall` (interface)

```ts
arguments: string
id: string
name: string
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

## `ToolCallRenderer` (type)

```ts
export type ToolCallRenderer = (info: ToolCallInfo) => ReactNode | null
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

