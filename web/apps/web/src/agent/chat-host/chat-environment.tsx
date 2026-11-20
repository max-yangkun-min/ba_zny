import {
  type ChatEnvironment,
  ChatEnvironmentProvider,
  type ChatVirtualizer,
  type ChatVirtualizerOptions,
  useChatEnvironment,
} from "@blade-hq/agent-react/internal"
import { ChatInput } from "@blade-hq/agent-react/rich-input"
import { useVirtualizer } from "@tanstack/react-virtual"
import { type ComponentType, lazy, type ReactNode, Suspense, useMemo } from "react"
import { markdownEnvironment } from "./markdown-environment"
import { ReasoningMarkdown } from "./ReasoningMarkdown"
import { ResourceIframe } from "./ResourceIframe"

const DeveloperMessageList = lazy(async () => ({
  default: (await import("../components/chat/DeveloperMessageList")).DeveloperMessageList,
}))

function useChatVirtualizer(options: ChatVirtualizerOptions): ChatVirtualizer {
  const { onChange, ...rest } = options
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
  DeveloperMessageList: (props) => (
    <Suspense fallback={null}>
      <DeveloperMessageList {...props} />
    </Suspense>
  ),
  Composer: ChatInput,
}

export function ChatRuntimeEnvironment({ children }: { children: ReactNode }) {
  const base = useChatEnvironment()
  const value = useMemo(() => ({ ...base, ...runtimeEnvironment }), [base])
  return <ChatEnvironmentProvider value={value}>{children}</ChatEnvironmentProvider>
}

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
