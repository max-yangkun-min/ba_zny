// 公开面：接入方（npm、<blade-chat> 的 window.BladeAgent）可以依赖的全部名字。
// 第一方（内置 Web、浏览器插件、agent-react）用到的其余内部件从
// `@blade-hq/agent-client/internal` 取，那个入口不承诺版本间兼容。

// ============================== 客户端 ==============================
export { BladeClient } from "./blade-client"
export type { BladeClientOptions, UploadProgress } from "./blade-client"
export { BladeApiError } from "./rest"
export type { LoginOptions, LoginResult, TokenStorageMode } from "./auth-login"

// ============================== SDK 身份 ==============================
export { SDK_NAME, SDK_VERSION } from "./version"

// ============================== 实时会话 ==============================
export { AgentSession } from "./session/agent-session"
export type { AttachAppOptions, SendOptions, PreparedSend, PreparedSendOptions, DeliveryReceipt } from "./session/agent-session"
export { AgentSessionError } from "./session/errors"
export type { AgentSessionEvents, AgentSessionEventName } from "./session/events"
export type { WorkflowRunEntry, WorkflowRunState } from "./session/workflow"
export type {
  ActiveCompactionState,
  AgentLoopInfo,
  AskUserAnswerData,
  ConnectionStatus,
  ReplaySnapshot,
  SessionState,
} from "./session/state"
export { SessionSetupError } from "./session/definition"
export type {
  SessionConfig,
  SessionDefinition,
  SessionSetupStage,
  SkillDefinition,
  SkillFile,
  SolutionDefinition,
  TextFile,
} from "./session/definition"
export type {
  QueuedMessage,
  QueuedMessageStatus,
  QueueOperationResult,
  SessionQueueSnapshot,
} from "./session/queue"

// ============================== 页面协作 ==============================
export type { CommandHandler } from "./commands/registry"
export type {
  BladeChatMountRenderers,
  MountHandle,
  MountRenderer,
  MountRendererObject,
  MountResult,
} from "./embed/mount-renderer"

// ============================== 资源 ==============================
// 只有登录、会话、模型目录、远程电脑、headless 进入类型化公共面。其余后端接口
// 对照 Swagger（<baseUrl>/docs）用原生 fetch 调用，把 client.token 填进 Authorization 头。
export type {
  AuthResource,
  ExchangeCodeParams,
  ExchangeCodeResult,
  ProvidersResponse,
  UserInfo,
} from "./resources/auth"
export type { HeadlessResource } from "./resources/headless"
export type { RunOptions, RunResult, RunTrace } from "./types/sdk-profile"
export type { ModelsResource, ModelCatalog, ModelOption } from "./resources/models"
export type { ComputersResource } from "./resources/computers"
export type { AccountComputer, SessionComputer } from "./resources/computers"
export type {
  AppCliAttachment,
  AppCliDefinition,
  CreateSessionRequest,
  UpdateSessionConfigurationRequest,
  SessionConfiguration,
  McpSourceConfig,
  FileEntry,
  PaginatedSessionsResult,
  SessionsResource,
  SessionTurnsPage,
  SessionTurnsQuery,
  UploadFileEntry,
  UploadFilesOptions,
} from "./resources/sessions"
export { DEFAULT_REPLAY_SPEED, SessionInfo, SessionStatus } from "./schemas/session"
export type { ReplaySpeed, ReplayState, SessionDetail } from "./schemas/session"

// ============================== 消息 ==============================
export type {
  ChatMessage,
  FileContentPart,
  ImageUrlContentPart,
  MemoryRefInfo,
  MessageContent,
  MessageContentPart,
  TextContentPart,
  ToolCallInfo,
  WorkflowStepInfo,
} from "./schemas/message"
export {
  chatErrorForDisplay,
  contentPreview,
  getFileParts,
  getImageParts,
  getTextContent,
  groupMessagesByLoop,
  transformSlashCommand,
} from "./schemas/message-utils"
export type { SkillMentionAvailability } from "./schemas/message-utils"
export { userFacingErrorText } from "./shared/oom"

export { normalizeTopicAssetRefs } from "./schemas/topic-assets"
export type { TopicAssetRef } from "./schemas/topic-assets"

export type { ChatGroup, ChatGroupRole, ChatGroupMember, ChatGroupTask, CreateChatGroupTask, UpdateChatGroupTask, ChatGroupAsset, ChatGroupAssetList } from "./resources/chat-groups"

export { normalizePluginRefs, normalizeMessageRefs } from "./schemas/plugin-refs"
export type { PluginRef, SkillRef, MessageRef } from "./schemas/plugin-refs"

export type { ToolEvidence } from "./schemas/projection"

export { ToolProvider } from "./tool-provider"
export type { ToolProviderOptions, ProviderTool, ProviderToolResult } from "./tool-provider"

export type { ContextAttachment } from "./schemas/context-attachments"

export { SandboxResource, type SandboxScriptRequest, type SandboxScriptResult } from "./resources/sandbox"
