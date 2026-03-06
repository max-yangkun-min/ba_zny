// Schemas
export { SessionStatus, SessionInfo } from "./schemas/session"
export { TaskStatus, Task } from "./schemas/task"
export type {
  ChatMessage,
  ToolCallInfo,
  MessageContent,
  MessageContentPart,
  TextContentPart,
  ImageUrlContentPart,
} from "./schemas/message"
export type {
  ContentDelta,
  ToolCallCreated,
  ToolResultDone,
  LlmResponseDone,
  ChatEnd,
  SystemError,
  SessionStatusEvent,
} from "./schemas/event"
export type { BackgroundTask } from "./schemas/background"
export type { SkillSummary, SkillDetail } from "./schemas/skill"

// API
export { configureClient, getBaseUrl, apiFetch, apiFetchText } from "./api/client"
export * as sessionsApi from "./api/sessions"
export * as skillsApi from "./api/skills"
export * as authApi from "./api/auth"
export { initSocket, getSocket, agentSocket } from "./api/socket"

// Stores
export { useAuthStore } from "./stores/auth-store"
export { useSessionStore } from "./stores/session-store"
export { useChatStore } from "./stores/chat-store"
export { useTaskStore } from "./stores/task-store"
export { useRuntimeStore, type RuntimeEvent } from "./stores/runtime-store"
export { useBackgroundStore } from "./stores/background-store"
export { useUiStore, type PreviewTarget } from "./stores/ui-store"

// Hooks
export { useChat } from "./hooks/use-chat"
export { useSession } from "./hooks/use-session"

// Utilities
export { cn } from "./lib/utils"

// Types
export type * from "./types"
