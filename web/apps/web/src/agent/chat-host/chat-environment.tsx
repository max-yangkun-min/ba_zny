/**
 * 内置 Web 聊天环境里带重依赖的部分：虚拟列表、shiki 代码高亮、mermaid、业务卡片代码块、思考过程的
 * streamdown、资源卡片桥接、富输入、开发者视图。只由聊天相关的 chunk 引入（ChatView、MessageList、
 * MarkdownContent 的内置 Web 包装），不进首屏；叠加在应用根部的基础环境之上。
 */
import {
  type ChatEnvironment,
  ChatEnvironmentProvider,
  type ChatVirtualizer,
  type ChatVirtualizerOptions,
  useChatEnvironment,
} from "@blade-hq/agent-react/internal"
import { ChatInput } from "@blade-hq/agent-react/rich-input"
import { useVirtualizer } from "@tanstack/react-virtual"
import { type ComponentType, type ReactNode, useMemo } from "react"
import { DeveloperMessageList } from "../components/chat/DeveloperMessageList"
import { markdownEnvironment } from "./markdown-environment"
import { ReasoningMarkdown } from "./ReasoningMarkdown"
import { ResourceIframe } from "./ResourceIframe"

function useChatVirtualizer(options: ChatVirtualizerOptions): ChatVirtualizer {
  const { onChange, ...rest } = options
  // tanstack 的实例满足聊天列表用到的那部分接口；onChange 回传的也是同一个实例
  return useVirtualizer({
    ...rest,
    onChange: onChange ? (instance, sync) => onChange(instance as unknown as ChatVirtualizer, sync) : undefined,
  }) as unknown as ChatVirtualizer
}

const runtimeEnvironment: ChatEnvironment = {
  ...markdownEnvironment,
  useVirtualizer: useChatVirtualizer,
  ReasoningMarkdown,
  ToolUiCard: ResourceIframe,
  DeveloperMessageList,
  Composer: ChatInput,
}

export function ChatRuntimeEnvironment({ children }: { children: ReactNode }) {
  const base = useChatEnvironment()
  const value = useMemo(() => ({ ...base, ...runtimeEnvironment }), [base])
  return <ChatEnvironmentProvider value={value}>{children}</ChatEnvironmentProvider>
}

/** 给从 `@/agent` 导出的聊天组件（方案布局等运行时代码用）套上完整环境。 */
export function withChatRuntimeEnvironment<P extends object>(Component: ComponentType<P>): ComponentType<P> {
  function WithChatRuntimeEnvironment(props: P) {
    return (
      <ChatRuntimeEnvironment>
        <Component {...props} />
      </ChatRuntimeEnvironment>
    )
  }
  WithChatRuntimeEnvironment.displayName = `WithChatRuntimeEnvironment(${Component.displayName ?? Component.name})`
  return WithChatRuntimeEnvironment
}
