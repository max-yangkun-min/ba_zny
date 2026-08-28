export { attachClientToStores, bootstrapBladeClient, getBootstrappedClient } from "./bootstrap"
export { BladeContext } from "./context"
export { BladeClientProvider, useBladeClient } from "./provider"
export type { BladeClientProviderProps } from "./provider"
// Schemas

export * as apiKeysApi from "./api/api-keys"
export * as appDevTemplatesApi from "./api/app-dev-templates"
export type { ApiKeyCreateResponse, ApiKeyPublic } from "./api/api-keys"
export * as authApi from "./api/auth"
export * as envBucketsApi from "./api/env-buckets"
export type { EnvBucket, PlatformEnvBucket } from "./api/env-buckets"
// API
export {
  apiFetch,
  apiFetchResponse,
  apiFetchText,
  getAuthedUrl,
  getBaseUrl,
} from "./api/client"
export type * from "./api/client"
export * as memoriesApi from "./api/memories"
export * as gisApi from "./api/gis-api"
export * as modelsApi from "./api/models"
export * as modelConfigApi from "./api/model-config"
export {
  applyModelProbeSuite,
  createModelProbeRun,
  dryRunModelRequest,
  getModelProbeRun,
  runModelProbeSuite,
} from "./api/model-config"
export type {
  ApplyProbeRequest,
  ContextWindowDetectionResult,
  DialectMatchedBy,
  DialectOption,
  DryRunResult,
  ProbeReport,
  ProbeResult,
  ProbeRun,
  ProbeRunStatus,
  ProbeStatus,
  ModelCandidatesRequest,
  ModelCandidatesResult,
  ModelConfigProbe,
  ModelConfigTestResult,
  ModelAuthMode,
  RuntimeModelConfig,
  RuntimeModelConfigCollection,
  RuntimeModelDetails,
  RuntimeModelService,
  RuntimeProviderConfig,
  ThinkingRequestFormat,
  UpdateModelDetails,
  UpdateRuntimeModelService,
  UpdateRuntimeModelConfig,
  UpdateRuntimeProvider,
} from "./api/model-config"
export type {
  Memory,
  MemoryCreateBody,
  MemoryListParams,
  MemoryListResponse,
} from "./api/memories"
export * as partnerSkillApi from "./api/partner-skill"
export * as publishedAppsApi from "./api/published-apps"
export type {
  PublishedApp,
  PublishedAppListResponse,
  PublishedAppStatus,
  UnpublishAppResponse,
} from "./schemas/published-apps"
export * as prodSolutionApi from "./api/prod-solution"
export type {
  DagPayload,
  DagVersion,
  DagVersionListItem,
  DslStep,
  ArchitectureNode,
  ArchitecturePayload,
  ArchitectureVersion,
  ArchitectureVersionListItem,
  MulticaAgent,
  MulticaRuntime,
  ProdAgentCatalogSolution,
  ProdAgentRecord,
  ProdAgentPreviewUrl,
  ProdUser,
  ProdUserTokenStatus,
  UserWorkspace,
  WorkspaceIssue,
  WorkspaceIssueTaskRun,
  WorkspaceIssueTimelineEntry,
  WorkspaceIssueUsageSummary,
  WorkspaceMember,
  IssueAssigneeType,
  IssuePriority,
  IssueStatus,
  ProdSolution,
} from "./api/prod-solution"
export * as sessionsApi from "./api/sessions"
export type { SessionExtraInfo } from "./api/sessions"
export * as userPreferencesApi from "./api/user-preferences"
export * as userProfileApi from "./api/user-profile"
export type { SaveUserProfile, UserProfile } from "./api/user-profile"
export * as solutionsApi from "./api/solutions"
export * as scenariosApi from "./api/scenarios"
export * as scheduledTasksApi from "./api/scheduled-tasks"
export { uploadFiles } from "./api/sessions"
export * as skillsApi from "./api/skills"
export type { GlobalSkillStats, InstalledRegistrySkill } from "./api/skills"
export * from "./api/registry"
export {
  agentSocket,
  getCaptureFrame,
  getSocket,
  setOnWorkspaceFilesChanged,
} from "./api/socket"
// Hooks
export { useChat } from "./hooks/use-chat"
export { useBackgroundTasks } from "./hooks/use-background-tasks"
export { useGisState, useRuntimeConfig } from "./hooks/use-gis"
export { useCheckSkillFile } from "./hooks/use-check-skill-file"
export { useCheckSolutionFile } from "./hooks/use-check-solution-file"
export { useGlobalSkillStats } from "./hooks/use-global-skill-stats"
export { useInputHistory } from "./hooks/use-input-history"
export {
  useSessionReplay,
  startReplaySessionOnce,
  REPLAY_SPEED_OPTIONS,
} from "./hooks/use-session-replay"
export {
  useModelConfig,
  usePreferredModel,
  useReasoningLevelPreference,
} from "./hooks/use-model-preferences"
export { useResolvedModel } from "./hooks/use-resolved-model"
export { useSession } from "./hooks/use-session"
export { useSkills } from "./hooks/use-skills"
export { useVoiceInput } from "./asr/use-voice-input"
export type { UseVoiceInputOptions, UseVoiceInputResult, VoiceInputStatus } from "./asr/use-voice-input"
export { buildVoiceInputUnavailableError } from "./asr/voice-input-support"
export type { VoiceInputError } from "./asr/voice-input-support"
export { useTiptapVoiceInput } from "./asr/use-tiptap-voice-input"
export type { UseTiptapVoiceInputOptions, UseTiptapVoiceInputResult } from "./asr/use-tiptap-voice-input"
export { VoiceWaveform } from "./asr/VoiceWaveform"
export {
  fetchKnowledgeBases,
  useAgents,
  useDataSources,
  useKnowledgeBases,
  useToolProviders,
} from "./hooks/use-registry"
// Utilities
export { cn, copyToClipboard } from "./lib/utils"
export {
  buildStepRanges,
  deriveDeprecateEntryIds,
  type StepMessageRange,
} from "./lib/step-ranges"
export {
  buildWhatIfPrompt,
  parseWhatIfPrompt,
  type BuildWhatIfPromptInput,
  type ParsedWhatIfPrompt,
  type WhatIfQuote,
} from "./lib/whatif-prompt"
export {
  clearSessionAnalyticsContext,
  getSessionAnalyticsContext,
  isAnalyticsGenerationCurrent,
  setAnalyticsDisabled,
  setAnalyticsClient,
  setAnalyticsLoading,
  setSessionAnalyticsContext,
  trackEvent,
  trackEventOnce,
  trackSessionEvent,
  trackSessionEventOnce,
  type AnalyticsEventName,
  type ProductAnalyticsContext,
  type ProductSurface,
} from "./lib/analytics"
export {
  buildBinaryPreviewTarget,
  buildSessionBinaryPreviewTarget,
  getSessionSqlitePath,
  isOfficePdfPreviewable,
  isSqlitePreviewable,
  resolveSessionFilePreviewTarget,
  resolveTextPreviewType,
  toSessionRelativeFilePath,
} from "./lib/session-file-preview"
export { locateHtmlElementSource } from "./lib/html-source-locator"
export type { HtmlSourceLocation, HtmlSourceLocatorElement } from "./lib/html-source-locator"
export { buildHtmlElementSelectionContext } from "./lib/html-element-selection"
export type {
  BuildHtmlElementSelectionInput,
  HtmlElementSelectionContext,
  HtmlElementSelectionRaw,
  PendingHtmlElementContext,
} from "./lib/html-element-selection"
export {
  isSafePageSourcePath,
  resolvePageSourceLocation,
} from "./lib/page-source-location"
export type {
  PageSourceLocationHint,
  VerifiedPageSourceLocation,
} from "./lib/page-source-location"
export {
  buildMessageContent,
  getTextContent,
  groupMessagesByLoop,
  isHiddenInternalMessage,
  transformSlashCommand,
} from "./lib/chat"
export {
  ATTACHMENT_SIZE_LIMIT_BYTES,
  formatFileSize,
  splitFilesBySize,
} from "./lib/attachment-upload"
export type { OversizedFileInfo } from "./lib/attachment-upload"
export {
  getCodeLanguageFromFilename,
  normalizeCodeLanguage,
  useHighlightedCodeHtml,
} from "./lib/code-highlight"
export {
  attachHostBridgeListener,
  dispatchBladeBridge,
  isInsideIframe,
  postToParent,
  subscribeBladeBridge,
} from "./lib/parent-bridge"
export type { BladeBridgeEnvelope, BladeBridgeHandler } from "./lib/parent-bridge"
export { isUiMeta } from "./lib/ui-meta"
export type { UiMeta } from "./lib/ui-meta"
export { resourceBridgeDispatch } from "./lib/resource-bridge"
export type { ResourceBridgeAction, ResourceBridgeDispatchParams } from "./lib/resource-bridge"
export { MarkdownContent } from "./components/markdown/MarkdownContent"
export { CardCodeBlock } from "./components/card/CardCodeBlock"
export {
  ChatInput,
  ChatView,
  MessageList,
  SkillStatusBar,
  ReasoningModeSelect,
  PlanningToggle,
} from "./components/chat"
export type { ChatSendOptions } from "./components/chat"
export { ModelSelector } from "./components/model/ModelSelector"
export { FileSizeLimitDialog } from "./components/chat/FileSizeLimitDialog"
export { ResourceIframe } from "./components/chat/ResourceIframe"
export { SkillCompletionMenu } from "./components/chat/SkillCompletionMenu"
export type { SkillCompletionMenuRef } from "./components/chat/SkillCompletionMenu"
export {
  FileCompletionMenu,
  installSuggestionOutsideDismiss,
  getUserHomeSuggestionItems,
} from "./components/chat/FileCompletionMenu"
export type {
  FileCompletionMenuProps,
  FileCompletionMenuRef,
  MentionSuggestionItem,
} from "./components/chat/FileCompletionMenu"
export { KbMention, isKbSuggestionItem } from "./components/chat/extensions/kb-mention"
export type { KbMentionAttrs, KbSuggestionItem } from "./components/chat/extensions/kb-mention"
export { filterKbSuggestions, toKbSuggestionItems, withKbSuggestionTimeout, notifyWhenKbSuggestionsArriveLate } from "./lib/kb-suggestions"
export {
  SkillMention,
  skillMentionSuggestionKey,
  workflowParamsTail,
  workflowRunText,
} from "./components/chat/extensions/skill-mention"
export { WorkflowMention } from "./components/chat/extensions/workflow-mention"
export type { SkillSuggestionItem } from "./components/chat/extensions/skill-mention"
export { getSkillSuggestions, getSlashSuggestions } from "./lib/skill-suggestions"
export type { SkillMentionAvailability } from "./lib/chat"
export {
  buildEditorDocumentWithKbMentions,
  collectKbMentions,
  findLeadingSkillMention,
  serializeEditorContent,
} from "./lib/composer-content"
export type { EditorJSON, KbMentionRef } from "./lib/composer-content"
export {
  FileMention,
  fileMentionSuggestionKey,
} from "./components/chat/extensions/file-mention"
export type { FileSuggestionItem } from "./components/chat/extensions/file-mention"
export type { BackgroundTask } from "./schemas/background"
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
export type {
  ChatMessage,
  FileContentPart,
  ImageUrlContentPart,
  MessageContent,
  MessageContentPart,
  TextContentPart,
  ToolCallInfo,
} from "./schemas/message"
export { SessionInfo, SessionStatus } from "./schemas/session"
export type {
  ModeId,
  PrimarySkillParallelMode,
  PrimarySkillSnapshot,
  PrimarySkillStageSpec,
  PrimarySkillStepSpec,
  SessionDetail,
  SessionPortMapping,
  PublishedSolutionRef,
  SkillEditorTemplateId,
  TemplateId,
} from "./schemas/session"
export { LayoutType } from "./types/solution"
export type { BizRole, Solution, SolutionAppUiConfig, SolutionAppField, SolutionAppState } from "./types/solution"
export * from "./schemas/studio/resource-base"
export * from "./schemas/studio/database"
export * from "./schemas/studio/tool"
export * from "./schemas/knowledge-base"
export * from "./schemas/studio/agent"
export * from "./schemas/studio/scene"
export * from "./schemas/studio/env"
export {
  PartnerSkillFile,
  PartnerSkillInstallPayload,
  PartnerSkillInstallResult,
  PartnerSkillName,
  SessionSkillFile,
  SessionSkillName,
  SessionSkillUploadPayload,
  SessionSkillUploadResult,
} from "./schemas/partner-skill"
export type {
  PartnerSkillFile as PartnerSkillFileData,
  PartnerSkillInstallPayload as PartnerSkillInstallPayloadData,
  PartnerSkillInstallResult as PartnerSkillInstallResultData,
  PartnerSkillName as PartnerSkillNameData,
  SessionSkillFile as SessionSkillFileData,
  SessionSkillName as SessionSkillNameData,
  SessionSkillUploadPayload as SessionSkillUploadPayloadData,
  SessionSkillUploadResult as SessionSkillUploadResultData,
} from "./schemas/partner-skill"
export { skillDisplayName } from "./schemas/skill"
export type {
  ParallelMode,
  SkillDetail,
  SkillSearchResult,
  SkillSummary,
  StageSpec,
  StepSpec,
} from "./schemas/skill"
export type {
  BladeHubScenarioResource,
  CreateQuickScenarioPayload,
  PreviewUrlItem,
  QuickScenario,
  UpdateQuickScenarioPayload,
} from "./api/scenarios"
export type {
  ScheduledTaskCreatePayload,
  ScheduledTaskUpdatePayload,
} from "./api/scheduled-tasks"
export {
  ScheduledTask,
  ScheduledTaskCalendarItem,
  ScheduledTaskRun,
} from "./schemas/scheduled-task"
export type {
  ScheduledTask as ScheduledTaskData,
  ScheduledTaskCalendarItem as ScheduledTaskCalendarItemData,
  ScheduledTaskRun as ScheduledTaskRunData,
} from "./schemas/scheduled-task"
export { Task, TaskStatus } from "./schemas/task"
export type {
  GisGoal,
  GisGoalStatus,
  GisMapCommand,
  GisResource,
  GisState,
  GisTarget,
  RuntimeConfig,
} from "./schemas/gis"
// Card system
export { cardRegistry, CardJSON } from "./lib/card-registry"
export type { Card, CardComponent, CardComponentProps } from "./lib/card-registry"
export { CardContext, useCardContext } from "./components/card/CardContext"
export { useCardStateStore } from "./stores/card-state-store"
export { useCardState } from "./hooks/use-card-state"
// Stores
export { useAuthStore } from "./stores/auth-store"
export { useBackgroundStore } from "./stores/background-store"
export { useChatStore } from "./stores/chat-store"
export { type ConnectionStatus, useConnectionStore } from "./stores/connection-store"
export { useRuntimeFeaturesStore } from "./stores/runtime-features-store"
export { type RuntimeEvent, useRuntimeStore } from "./stores/runtime-store"
export { invalidateHomeSidebarSessions, useSessionStore } from "./stores/session-store"
export { useGisStore } from "./stores/gis-store"
export { useTaskStore } from "./stores/task-store"
export { useUiBridgeStore } from "./stores/ui-bridge-store"
export {
  readStoredRightTab,
  rememberRightTab,
  resolveEffectiveTheme,
  sanitizeEliteDesignPreviewUri,
  type ActiveRightTab,
  type PreviewTarget,
  useUiStore,
} from "./stores/ui-store"

// Types
export type * from "./types"
