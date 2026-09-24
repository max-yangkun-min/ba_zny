// 第一方内部入口（`@blade-hq/agent-react/internal`）：内置 Web、浏览器插件用的聊天内部块、
// 判定逻辑与连接器组件。包含公开入口的全部内容；不进 public-api.md、README 不写，
// 版本之间不做任何兼容保证。
export * from "./index"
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
} from "./hooks/use-turn-navigation"
export { TurnNavRail } from "./components/TurnNavRail"
export type { TurnNavRailProps } from "./components/TurnNavRail"
export type { UseLlmChatResult } from "./hooks/use-llm-chat"

// ============================== 聊天界面 ==============================
// 下层组件：已经确定要哪种模式的可以直接用，不必经 ChatView 分流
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
export { SessionPluginConfigForm } from "./components/SessionPluginConfigForm"
export type {
  SessionPluginConfigDraft,
  SessionPluginConfigFormProps,
} from "./components/SessionPluginConfigForm"
export { AgentChat } from "./components/AgentChat"
export type { AgentChatProps } from "./components/AgentChat"
export { LlmChat } from "./components/LlmChat"
export type { LlmChatProps } from "./components/LlmChat"
export type { LlmAdvancedSettings, LlmOverride } from "./components/LlmAdvancedSettings"
export { ExternalAnchor, normalizeAdjacentUrlFormatting, stripSystemReminders } from "./components/MarkdownContent"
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
  CurrentPlanPanel,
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
export { collectMemoryRefs, MemoryRefsHint } from "./components/AssistantTurnBlock"
export { ToolUiCardView } from "./components/ToolUiCardView"
export { McpAppCard } from "./components/McpAppCard"
export type { McpAppMessage } from "./components/McpAppCard"
export { SessionMemoryToggle } from "./components/SessionMemoryToggle"
export type { SessionMemoryToggleProps } from "./components/SessionMemoryToggle"
export { SessionQueuePanel, isQueuePanelVisible } from "./components/SessionQueuePanel"
export type { SessionQueuePanelProps } from "./components/SessionQueuePanel"

// ============================== 判定逻辑（不许各写一份） ==============================
// apps/web 已开始按能力逐步消费这个包（见仓库 CLAUDE.md「聊天界面的能力先进
// SDK」一节），但两端 UI 尚未整体收敛。这里先把电脑镜像的判定规则导出，让它可以被
// SDK 接入方真正拿到、而不是完全不可达的死代码；接入方要自己实现「电脑镜像」
// 标签页 UI 时可以直接复用这份判定，不用重新猜一遍规则。
//
// `isAgentComputerCommand`/`isAgentComputerToolCall` 只回答"是不是一次 launch
// 尝试"，`classifyAgentComputerLaunchOutcome` 才回答"这次 launch 最终成不成功"
// ——只导出前者会让接入方把"尝试过"当成"已经展示"，对失败/待定的 launch 也
// 展示出电脑镜像面板，跟内置 Web 的实际行为不一致（Codex review 指出），所以
// 完整判定也要一并导出。
export {
  isAgentComputerCommand,
  isAgentComputerToolCall,
  classifyAgentComputerLaunchOutcome,
} from "./lib/agent-computer-command"
export type { AgentComputerLaunchOutcome } from "./lib/agent-computer-command"


export { AgentTaskCard } from "./components/AgentTaskCard"
export type { AgentTaskCardProps, AgentTaskStatus } from "./components/AgentTaskCard"

export { SessionBranchPicker } from "./components/SessionBranchPicker"
export type { SessionBranchPickerProps } from "./components/SessionBranchPicker"

export { MessageImage, type MessageImageProps } from "./components/MessageImage"

export { BackgroundWakeNotice } from "./components/BackgroundWakeNotice"
