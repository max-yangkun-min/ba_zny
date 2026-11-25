// 第一方内部入口：内置 Web、浏览器插件、agent-react 共用的状态机内部件与判定逻辑。
// 包含公开入口的全部内容，第一方文件只需要从这一个路径 import。
// 这里的名字不进 public-api.md、README 不写，版本之间不做任何兼容保证。
export * from "./index"
export { extractErrorDetail } from "./rest"

export { isEntryGoneError } from "./resources/sessions"
export { PollingBackoff } from "./polling-backoff"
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

export { SessionHub } from "./session/hub"
export type { SessionConnectOptions, SessionHubEvents, SessionHubOptions } from "./session/hub"
export { captureClientInputTime, sessionStatusFromChatEnd } from "./session/agent-session"
export type { ChatEndPayload, SessionDetailSnapshot } from "./session/agent-session"
export {
  isWorkflowRunToolName,
  workflowEntriesFromOutput,
  workflowNameFromArguments,
} from "./session/workflow"
export { isMcpAppData } from "./schemas/mcp-app"
export type {
  McpAppArchive,
  McpAppContextState,
  McpAppContextUpdate,
  McpAppData,
} from "./schemas/mcp-app"
export {
  createInitialSessionState,
  parentForkToolCallIdFromTurn,
  messageContentFromTurn,
  upsertTurn,
  withTurns,
  reconcileHistoricalUserTurns,
  reconcileOptimisticUserTurns,
  toReplaySnapshot,
} from "./session/state"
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
export type { QueueAck } from "./session/queue"
export { prependOlder, replaceWindow } from "./session/history-page"
export type { LiveRevisionState } from "./session/history-page"

export type { CommandEnvelope, InboundAction, InboundEnvelope } from "./commands/protocol"
export { isCommandEnvelope, isInboundEnvelope } from "./commands/protocol"

export {
  computerDaemonVersion,
  computerOS,
  computerPlatformLabel,
  computerState,
  sortComputers,
} from "./resources/computers"
export type {
  AccountComputerList,
  ComputerOS,
  ComputerState,
  SessionComputerList,
} from "./resources/computers"
export {
  phoneSerialLabel,
  phoneState,
  sortPhones,
} from "./resources/phones"
export type { PhoneDevice, PhoneHealth, PhoneList, PhonePipeline, PhoneState } from "./resources/phones"
export { ModelsResource } from "./resources/models"
export { ComputersResource } from "./resources/computers"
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
export type { ChatGroup, ChatGroupRole, ChatGroupMember, ChatGroupTask, CreateChatGroupTask, UpdateChatGroupTask, ChatGroupAsset, ChatGroupAssetList } from "./resources/chat-groups"
export { PluginsResource } from "./resources/plugins"
export { ConnectorsResource } from "./resources/connectors"
export type { ConnectorArtifact, ConnectorApprovalStatus, ConnectorDomain, ConnectorAuthorization, ConnectorAuthorizationAction, ConnectorAuthorizationOptions, ConnectorAuthorizationPlan, ConnectorCapability, ConnectorPermission, ConnectorAuthorizationFailure, ConnectorAuthorizationStep, ConnectorDiagnostics, ConnectorRuntimeDiagnostics, ConnectorAuditEvent, AccountConnector, ConnectorDraft, ConnectorConnection, ConnectorConnectionView } from "./resources/connectors"
export type { PluginCatalogEntry } from "./resources/plugins"
export type { SiteVisitsResource, SiteVisitsSummary } from "./resources/site-visits"
export type {
  GlobalSearchConversationResult,
  GlobalSearchFileResult,
  GlobalSearchResult,
  GlobalSearchResultItem,
  HistoricalCommand,
  ImportSessionOptions,
  ResultFeedback,
  ResultFeedbackReason,
  SessionContextStats,
  SessionHistory,
  SessionTurnIndex,
  SessionTurnIndexItem,
  ShareLinkResult,
} from "./resources/sessions"

export type {
  ArchivedFileInfo,
  ArchivedToolCallInfo,
  CompactionInfo,
  ToolBridgeContent,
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
  extractTextAttachments,
  isBackgroundWakeMessage,
  isHiddenInternalMessage,
  normalizeMessageContent,
} from "./schemas/message-utils"
export type { ParsedTextAttachment, ParsedTextContext } from "./schemas/message-utils"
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
  ContentBlock,
  FinalArtifact,
  MemoryRef,
  PatchEnvelope,
  PendingQuestionRef,
  PostChatFollowup,
  RunTiming,
  ToolCallProjection,
  WorkflowStepProjection,
  TurnProjection,
} from "./schemas/projection"
export { latestPostChatFollowup } from "./schemas/projection-utils"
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
export type {
  ModeId,
  PublishedSolutionRef,
  ReplayPreview,
  SessionPortMapping,
  SessionSearchMatch,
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
export type * from "./types/sdk-profile"

export {
  acknowledgeTurnEvents,
  ClientProjectionBuilder,
  hasChatRunEvent,
} from "./shared/projection"
export type { RawEvent } from "./shared/projection"
export { AuthBusyReconnect, authBusyRetryDelayMs } from "./shared/auth-busy"
export { isOomText, OOM_MESSAGE } from "./shared/oom"
export { createSocket } from "./socket"
export type { CreateSocketOptions, TypedSocket } from "./socket"
export type { AsrAudioPayload } from "./types/socket-events"

export { normalizeTopicAssetRefs } from "./schemas/topic-assets"
export type { TopicAssetRef } from "./schemas/topic-assets"

export { normalizePluginRefs } from "./schemas/plugin-refs"
export type { PluginRef } from "./schemas/plugin-refs"

export type { ToolEvidence } from "./schemas/projection"

export { getServerTime, syncServerTime } from "./server-clock"

export { isLocalConnectorName } from "./resources/connectors"

export type { FileOpenerInstance } from "./resources/sessions"
export type { PluginFileOpener } from "./resources/plugins"
export { packEventTitle } from "./shared/pack-events"

export { readPlanDocument } from "./schemas/plan"

export { completionNotice, namedSubagent } from "./shared/completion-notices"
export type { CompletionNotice, CompletionSource, NamedSubagent } from "./shared/completion-notices"
export type { BoardTaskStatus, ProjectTaskSummary } from "./schemas/board"
export { isReadOnlySession } from "./session/state"
