// ============================== 客户端 ==============================
export { BladeClient } from "./blade-client"
export type { BladeClientOptions, UploadProgress } from "./blade-client"
export { BladeApiError } from "./rest"
export { isEntryGoneError } from "./resources/sessions"
export { PollingBackoff } from "./polling-backoff"
export type { LoginOptions, LoginResult, TokenStorageMode } from "./auth-login"
export {
  EMPTY_PLATFORM_ENDPOINTS,
  loadPlatformEndpoints,
  resolveServiceUrl,
} from "./platform-endpoints"
export type {
  LoadPlatformEndpointsOptions,
  PlatformEndpoints,
  PlatformServiceName,
} from "./platform-endpoints"

// ============================== SDK 身份 ==============================
export { SDK_NAME, SDK_VERSION } from "./version"

// ============================== 实时会话 ==============================
export { AgentSession, sessionStatusFromChatEnd } from "./session/agent-session"
export type { AttachAppOptions, SendOptions } from "./session/agent-session"
export { AgentSessionError } from "./session/errors"
export { SessionHub } from "./session/hub"
export type { SessionConnectOptions, SessionHubEvents, SessionHubOptions } from "./session/hub"
export type { ChatEndPayload, SessionDetailSnapshot } from "./session/agent-session"
export {
  isWorkflowRunToolName,
  workflowEntriesFromOutput,
  workflowNameFromArguments,
} from "./session/workflow"
export type { WorkflowRunEntry, WorkflowRunState } from "./session/workflow"
export type { AgentSessionEvents, AgentSessionEventName } from "./session/events"
export { isMcpAppData } from "./schemas/mcp-app"
export type {
  McpAppArchive,
  McpAppContextState,
  McpAppContextUpdate,
  McpAppData,
} from "./schemas/mcp-app"
export { SessionSetupError } from "./session/definition"
export type {
  SessionConfig,
  SessionDefinition,
  SessionSetupStage,
  SkillDefinition,
  SkillFile,
  TextFile,
  SolutionDefinition,
} from "./session/definition"
export {
  applyTurnPatch,
  createInitialSessionState,
  parentForkToolCallIdFromTurn,
  upsertTurn,
  withTurns,
  reconcileHistoricalUserTurns,
  reconcileOptimisticUserTurns,
  toReplaySnapshot,
} from "./session/state"
export type {
  AskUserAnswerData,
  AgentLoopInfo,
  ActiveCompactionState,
  ConnectionStatus,
  ReplaySnapshot,
  SessionState,
} from "./session/state"
// 会话消息队列（issue #2529）：类型、快照合并规则与文案由这一个模块定义，
// SDK 状态机、agent-react 与内置 Web 共用同一份判定。
export {
  EMPTY_SESSION_QUEUE,
  canCancelQueuedMessage,
  canDeliverQueuedMessage,
  canEditQueuedMessage,
  isSessionQueueSnapshot,
  parseQueueAck,
  queuePauseReasonLabel,
  queuedMessageStatusLabel,
  shouldApplySnapshot,
} from "./session/queue"
export type {
  QueueAck,
  QueueOperationResult,
  QueuedMessage,
  QueuedMessageStatus,
  SessionQueueSnapshot,
} from "./session/queue"

// ============================== 页面协作 ==============================
export { connectEmbedded } from "./commands/embedded"
export type { EmbeddedChat, EmbeddedChatOptions } from "./commands/embedded"
export type { CommandHandler } from "./commands/registry"
export type { CommandEnvelope, InboundAction, InboundEnvelope } from "./commands/protocol"
export { isCommandEnvelope, isInboundEnvelope } from "./commands/protocol"

// ============================== 资源方法 ==============================
// 只有会话、登录、模型目录、headless 进入类型化公共面。其余后端接口（技能、记忆、
// 场景……）SDK 一律不封装：对照后端 Swagger（<baseUrl>/docs）用原生
// fetch 调用，把 client.token 填进 Authorization 头即可。
export type {
  AuthResource,
  ExchangeCodeParams,
  ExchangeCodeResult,
  ProvidersResponse,
  UserInfo,
} from "./resources/auth"
export type { HeadlessResource } from "./resources/headless"
export { ComputersResource } from "./resources/computers"
export {
  canToggleComputer,
  computerDaemonVersion,
  computerOS,
  computerPlatformLabel,
  computerState,
  sortComputers,
} from "./resources/computers"
export type {
  AccountComputer,
  AccountComputerList,
  ComputerOS,
  ComputerState,
  SessionComputer,
  SessionComputerList,
} from "./resources/computers"
export { ModelsResource } from "./resources/models"
export type { ModelCatalog, ModelOption } from "./resources/models"
export type { SessionsResource } from "./resources/sessions"
export type { SessionPlugin, SessionPluginActivation } from "./resources/sessions"
export type {
  SessionPluginConfigError,
  SessionPluginConfigSet,
  SessionPluginConfigState,
  SessionPluginConfigStateName,
  SessionPluginConfigSummary,
  SessionPluginConfigUpdate,
} from "./resources/sessions"
export { ChatGroupsResource } from "./resources/chat-groups"
export type { ChatGroup } from "./resources/chat-groups"
export { PluginsResource } from "./resources/plugins"
export type { PluginCatalogEntry } from "./resources/plugins"
export type { SiteVisitsResource, SiteVisitsSummary } from "./resources/site-visits"
export { hasChatRunEvent } from "./shared/projection"
export type {
  CreateSessionRequest,
  AppCliAttachment,
  AppCliDefinition,
  FileEntry,
  ImportSessionOptions,
  PaginatedSessionsResult,
  GlobalSearchConversationResult,
  GlobalSearchFileResult,
  GlobalSearchResult,
  GlobalSearchResultItem,
  ResultFeedback,
  ResultFeedbackReason,
  HistoricalCommand,
  SessionContextStats,
  SessionHistory,
  SessionTurnsPage,
  SessionTurnsQuery,
  SessionTurnIndex,
  SessionTurnIndexItem,
  ShareLinkResult,
  UploadFileEntry,
  UploadFilesOptions,
} from "./resources/sessions"

// ============================== 协议类型 ==============================
export type {
  ArchivedFileInfo,
  ArchivedToolCallInfo,
  ChatMessage,
  CompactionInfo,
  FileContentPart,
  ImageUrlContentPart,
  MemoryRefInfo,
  MessageContent,
  MessageContentPart,
  TextContentPart,
  ToolBridgeContent,
  ToolCallInfo,
} from "./schemas/message"
export { inferToolStatus } from "./schemas/message"
export type {
  ChatEnd,
  ContentDelta,
  LlmResponseDone,
  SessionStatusEvent,
  SystemError,
  ToolCallArgumentsDelta,
  ToolCallCreated,
  ToolResultDelta,
  ToolResultDone,
} from "./schemas/event"
export {
  buildMessageContent,
  chatErrorForDisplay,
  contentPreview,
  extractTextAttachments,
  getFileParts,
  getImageParts,
  getTextContent,
  groupMessagesByLoop,
  isHiddenInternalMessage,
  isBackgroundWakeMessage,
  normalizeMessageContent,
  transformSlashCommand,
} from "./schemas/message-utils"
export {
  contextProjectionData,
  getContextDisplayState,
  getContextGroupDisplayState,
  groupAdjacentContextRuns,
} from "./schemas/context"
export type {
  ContextAction,
  ContextDisplayState,
  ContextGroupDisplayState,
  ContextProjectionData,
  ContextProjectionFields,
  ContextSourceInfo,
} from "./schemas/context"
export type {
  ParsedTextAttachment,
  ParsedTextContext,
  SkillMentionAvailability,
} from "./schemas/message-utils"
export type {
  ContentBlock,
  FinalArtifact,
  MemoryRef,
  PatchEnvelope,
  PendingQuestionRef,
  PostChatFollowup,
  RunTiming,
  ToolCallProjection,
  TurnProjection,
} from "./schemas/projection"
export { latestPostChatFollowup } from "./schemas/projection-utils"
// MCP App 卡片（tool_ui）共享判定：SDK UI 与 apps/web 用同一份实例、可见性、
// 身份和终态规则；样式与侧栏状态容器各自实现。
export {
  buildToolUiCardKey,
  collectInlineToolUiCards,
  collectPreviewToolUiCards,
  isAppDevToolUiCard,
  isInternalStatusToolUiCard,
  isToolUiCard,
  resolveToolUiCardContent,
} from "./shared/tool-ui-card"
export type {
  InlineToolUiCardEntry,
  PreviewToolUiCardEntry,
  ToolUiCard,
  ToolUiCardContentType,
} from "./shared/tool-ui-card"
export { prependOlder, replaceWindow } from "./session/history-page"
export type { LiveRevisionState } from "./session/history-page"
export { DEFAULT_REPLAY_SPEED } from "./schemas/session"
export { SessionInfo, SessionStatus } from "./schemas/session"
export type {
  ModeId,
  PrimarySkillParallelMode,
  PrimarySkillSnapshot,
  PrimarySkillStageSpec,
  PrimarySkillStepSpec,
  PublishedSolutionRef,
  ReplayPreview,
  ReplaySpeed,
  ReplayState,
  SessionDetail,
  SessionPortMapping,
  SessionSearchMatch,
  SkillEditorTemplateId,
  TemplateId,
} from "./schemas/session"
export { LayoutType } from "./schemas/solution"
export type {
  BizRole,
  Solution,
  SolutionAppField,
  SolutionAppState,
  SolutionAppUiConfig,
} from "./schemas/solution"
export { Task, TaskStatus } from "./schemas/task"
export type { BackgroundTask, BackgroundTaskStopResult } from "./schemas/background"

// 低层通道（apps/web 等高级集成用；一般第三方不需要）
export {
  acceptedPostChatFollowupCompletesLatestRun,
  acknowledgeTurnEvents,
  ClientProjectionBuilder,
} from "./shared/projection"
export type { RawEvent } from "./shared/projection"
export { AuthBusyReconnect, authBusyRetryDelayMs } from "./shared/auth-busy"
export { isOomText, OOM_MESSAGE, userFacingErrorText } from "./shared/oom"
export { createSocket } from "./socket"
export type { CreateSocketOptions, TypedSocket } from "./socket"
export type { AsrAudioPayload } from "./types/socket-events"
export type * from "./types/sdk-profile"
