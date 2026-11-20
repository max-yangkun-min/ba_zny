export * from "./index"
// 必须写成 "./chat/index" 而不是 "./chat"：tsup/esbuild 不展开目录形式的再导出，
// 写目录时 chat/index.ts 声明的 200 个运行时导出会被静默丢掉（只留下本文件显式导出的
// 那几十个），而 d.ts 由 tsc 生成、能正常展开，于是类型检查全过、接入方打包时才报
// Missing export（#4471）。构建末尾有 scripts/check-internal-exports.mjs 守住这一点。
export * from "./chat/index"
export { useBladeHost, useOptionalBladeClient } from "./context"
export { MountHostContext, MountSlot, mountRenderersToReact } from "./lib/mount-renderers"

export { useLlmChat } from "./hooks/use-llm-chat"
export { useMessagePin } from "./hooks/use-message-pin"
export type { UseMessagePinOptions } from "./hooks/use-message-pin"
export { useTypewriterReveal } from "./hooks/use-typewriter-reveal"
export type { UseTypewriterRevealResult } from "./hooks/use-typewriter-reveal"
export {
  latestUserSpeechEntryId,
  TURN_NAV_HIGHLIGHT_CLASS,
  turnNavItemsFromMessages,
  useTurnNavigation,
} from "./hooks/use-turn-navigation"
export type {
  TurnNavigationOptions,
  TurnNavigationResult,
  TurnNavigationSource,
  TurnNavArtifact,
  TurnNavEntry,
  TurnNavItem,
} from "./hooks/use-turn-navigation"
export type { UseLlmChatResult } from "./hooks/use-llm-chat"

export { ConnectorPanel } from "./components/ConnectorPanel"
export type { ConnectorPanelProps } from "./components/ConnectorPanel"
export { PluginConnectorList } from "./components/PluginConnectorList"
export type { ConfiguringPlugin, PluginConnectorListProps } from "./components/PluginConnectorList"
export { useSessionPluginActivation } from "./components/use-session-plugin-activation"
export type { UseSessionPluginActivationResult } from "./components/use-session-plugin-activation"
export {
  catalogToConnectorItems,
  filterConnectorItems,
  mergeConnectorItems,
} from "./components/plugin-connector"
export type { PluginConnectorItem } from "./components/plugin-connector"
export { selectionFromItem, triggerSummary, TRIGGER_ICON_LIMIT } from "./components/connector-panel-types"
export type {
  PluginConnectorSelection,
  TriggerSummary,
} from "./components/connector-panel-types"
export { SessionPluginSelector } from "./components/SessionPluginSelector"
export type { SessionPluginSelectorProps } from "./components/SessionPluginSelector"
export { SessionPluginIcon, sessionPluginLabel } from "./components/SessionPluginIcon"
export type { SessionPluginIconProps, SessionPluginLabelProps } from "./components/SessionPluginIcon"
export { PluginTriggerStack } from "./components/PluginTriggerStack"
export type { PluginTriggerStackProps } from "./components/PluginTriggerStack"
export { SessionPluginConfigDialog } from "./components/SessionPluginConfigDialog"
export type { SessionPluginConfigDialogProps } from "./components/SessionPluginConfigDialog"
export { SessionPluginConfigForm } from "./components/lazy-session-plugin-config-form"
export type {
  SessionPluginConfigDraft,
  SessionPluginConfigFormProps,
} from "./components/SessionPluginConfigForm"
export { AgentChat } from "./components/AgentChat"
export type { AgentChatProps } from "./components/AgentChat"
export { LlmChat } from "./components/LlmChat"
export type { LlmChatProps } from "./components/LlmChat"
export type { LlmAdvancedSettings, LlmOverride } from "./components/LlmAdvancedSettings"
export { DEFAULT_ALLOWED_TAGS, MarkdownRenderer } from "./components/markdown"
export type {
  AllowedTags,
  CodeBlockOverrides,
  LinkSafetyConfig,
  MarkdownComponents,
  MarkdownRendererProps,
  RawHtmlPlugin,
} from "./components/markdown"
export { WhatIfUserBubble } from "./components/WhatIfUserBubble"
export type { WhatIfUserBubbleProps } from "./components/WhatIfUserBubble"
export { parseWhatIfPrompt } from "./lib/whatif-prompt"
export type { ParsedWhatIfPrompt, WhatIfQuote } from "./lib/whatif-prompt"
export {
  getPlanUpdateDisplayState,
  isPlanUpdateTool,
  PLAN_AUTO_COLLAPSE_MS,
  parsePlanUpdate,
  pickCurrentPlanStep,
  PlanUpdateBlock,
} from "./components/PlanUpdateBlock"
export type { PlanUpdateDisplayState } from "./components/PlanUpdateBlock"
export { ContextCard, ContextGroupCard } from "./components/ContextCard"
export type { ContextCardProps, ContextGroupCardProps } from "./components/ContextCard"
export { ToolUiCardView } from "./components/ToolUiCardView"
export { McpAppCard } from "./components/lazy-mcp-app-card"
export type { McpAppMessage } from "./components/mcp-app-context"
export { SessionMemoryToggle } from "./components/SessionMemoryToggle"
export type { SessionMemoryToggleProps } from "./components/SessionMemoryToggle"
export { SessionQueuePanel, isQueuePanelVisible } from "./components/SessionQueuePanel"
export type { SessionQueuePanelProps } from "./components/SessionQueuePanel"

export { SessionBranchPicker } from "./components/SessionBranchPicker"
export type { SessionBranchPickerProps } from "./components/SessionBranchPicker"

export { MessageImage, type MessageImageProps } from "./components/MessageImage"

export { BackgroundWakeNotice } from "./components/BackgroundWakeNotice"

export { TopicAssetSubmitDialog, useTopicAssetSubmissionAccess } from "./components/TopicAssetSubmitDialog"
export type { TopicAssetSubmitDialogProps } from "./components/TopicAssetSubmitDialog"

export { CodeBlockPre } from "./chat/markdown/MarkdownContent"

export {
  ChatLoadingIndicator,
  formatLoadingElapsed,
  isPreparingReply,
  resolveLoadingStageLabel,
} from "./chat/ChatLoadingIndicator"

export { BrowserConnectionDialog } from "./components/BrowserConnectionDialog"

export { AccountConnectors } from "./components/AccountConnectors"

export { McpAppFrame } from "./components/lazy-mcp-app-frame"
export type { McpAppFrameProps } from "./components/McpAppFrame"
