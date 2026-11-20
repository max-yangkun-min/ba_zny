/**
 * 富输入子入口（`@blade-hq/agent-react/rich-input`）：Tiptap 编辑器、@ 提及、`/` 菜单、
 * 语音、模型选择等只给内置 Web 与浏览器插件用的输入能力都住在这个入口。
 *
 * 约束：这里的依赖闭包不得被主入口或 `<blade-chat>` 的 IIFE 入口静态引用——IIFE 会把
 * 能到达的模块全部内联（动态 import 也一样），重依赖一旦被引到就会进 blade-agent.js。
 * `scripts/check-embed-deps.mjs` 在 build:embed 时检查。
 */
export * from "./BackgroundTasksPill"
export * from "./ChatInput"
export * from "./ConnectButton"
export * from "./ModelSelector"
export * from "./ProgressCircle"
export * from "./SkillStatusBar"
export * from "./ComposerAttachmentViewport"
export * from "./FileCompletionMenu"
export * from "./FileSizeLimitDialog"
export * from "./PlanningToggle"
export * from "./ReasoningModeSelect"
export * from "./SkillCompletionMenu"
export * from "./extensions/file-mention"
export * from "./extensions/skill-mention"
export * from "./input-keyboard"
export * from "./lib/attachment-upload"
export * from "./lib/background-tasks-view"
export * from "./lib/client-query"
export * from "./lib/composer-content"
export * from "./lib/image-input-availability"
export * from "./lib/reasoning-levels"
export * from "./lib/session-data"
export * from "./lib/skill-suggestions"
export * from "./lib/token-estimate"
export * from "./lib/token-pressure"
export * from "./lib/upload-results"
export * from "./lib/user-home"
export * from "./model/model-data"
export * from "./model/resolve-model"
export * from "./model/use-composer-model"
export * from "./services"
export * from "./use-dismiss-skill-suggestions-on-mode-change"
export * from "./use-input-history"
export * from "./voice/VoiceWaveform"
export * from "./voice/use-tiptap-voice-input"
export * from "./voice/use-voice-input"
export * from "./voice/voice-input-support"

export * from "./extensions/topic-asset-mention"
export * from "./lib/topic-asset-suggestions"

export * from "./use-reference-candidates"

export { PluginMention, isPluginSuggestionItem } from "./extensions/plugin-mention"
export { getPluginSuggestionItems } from "./lib/plugin-suggestions"
export { collectPluginMentions, collectMessageMentions } from "./lib/composer-content"

export * from "./InputActionSubmenu"
export * from "./SkillActionMenu"

export * from "./ComposerControls"
