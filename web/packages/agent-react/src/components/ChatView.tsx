import { AgentChat, type AgentChatProps } from "./AgentChat"
import { LlmChat, type LlmChatHandle } from "./LlmChat"
import type { LlmAdvancedSettings, LlmOverride } from "./LlmAdvancedSettings"
import type { LlmChatOptions } from "../hooks/use-llm-chat"

export type {
  AssistantTextRendererProps,
  AskUserQuestionRendererProps,
  ChatViewClassNames,
  ChatViewRenderers,
  ChatViewSlots,
  PlanUpdateRendererProps,
  UserMessageRendererProps,
} from "../chat/customization"
export type { FollowupInteractionEvent } from "../chat/followup-interaction"

export interface ChatViewProps extends AgentChatProps {
  /** 挂哪个下层组件。默认 `agent`——不传就是接 Blade 智能体会话的原有行为。 */
  mode?: "agent" | "llm"
  /** `mode="llm"` 时的模型服务配置；`advanced` 打开输入框上方的「高级设置」。 */
  llm?: LlmChatOptions & {
    advanced?: boolean | LlmAdvancedSettings
    onOverrideChange?: (override: LlmOverride) => void
  }
  /** `mode="llm"` 时拿到操作句柄；智能体模式请用 `onSessionReady`。 */
  onLlmReady?: (handle: LlmChatHandle) => void
}

/**
 * 聊天界面。默认接 Blade 智能体会话，`mode="llm"` 时改接标准 OpenAI 对话接口。
 *
 * 这一层只做分流：两种模式各自是独立组件，已经确定要哪一种的可以直接用
 * `<AgentChat>` 或 `<LlmChat>`。
 */
export function ChatView(props: ChatViewProps) {
  // 参数保持单个 props、在函数体里解构：公共面报告会把参数列表原样印出来，
  // 在参数位置解构会让签名行发生变化，而这一行是接入方看兼容性的依据。
  const { mode, llm, onLlmReady, ...rest } = props
  if (mode === "llm") {
    if (!llm) {
      throw new Error('ChatView: mode="llm" 需要同时传 llm={{ baseURL, model }}')
    }
    return (
      <LlmChat
        {...llm}
        classNames={rest.classNames}
        renderers={rest.renderers}
        slots={rest.slots}
        placeholder={rest.placeholder}
        theme={rest.theme}
        onReady={onLlmReady}
      />
    )
  }
  return <AgentChat {...rest} />
}
