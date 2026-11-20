/**
 * 侧栏的聊天区：agent-react 的聊天面板与富输入，和内置 Web、`<blade-chat>` 同一套组件。
 * 模型选择与推理强度、`/` 菜单、`@` 知识库、技能状态、后台任务、连接器（插件开关）都用富输入基于
 * BladeClient 的默认实现；语音不开（侧栏没有语音配置入口，与原来一致）。
 */
import type { AgentSession, BladeClient, MessageContent } from "@blade-hq/agent-client"
import { type BladeHost, BladeProvider, useAgentSession, useBladeClient } from "@blade-hq/agent-react"
import {
  type ChatEnvironment,
  ChatEnvironmentProvider,
  ChatPanel,
  isLoopbackUrl,
  openInSessionSandboxBrowser,
  SessionSourceProvider,
  useSingleSessionSource,
} from "@blade-hq/agent-react/internal"
import { ChatInput, type ChatSendOptions } from "@blade-hq/agent-react/rich-input"
import { type ReactNode, useEffect, useMemo, useState, useSyncExternalStore } from "react"
import { toast } from "sonner"

function buildHost(client: BladeClient): BladeHost {
  return {
    async openPreview({ sessionId, url }) {
      if (!url) return
      if (!isLoopbackUrl(url)) {
        window.open(url, "_blank", "noopener,noreferrer")
        return
      }
      try {
        await openInSessionSandboxBrowser(client, sessionId, url)
      } catch {
        toast.error("打开失败，请稍后重试")
      }
    },
  }
}

const environment: ChatEnvironment = {
  Composer: ChatInput,
  notify(kind, message, options) {
    const toastOptions = { description: options?.description, duration: options?.duration }
    if (kind === "error") toast.error(message, toastOptions)
    else if (kind === "success") toast.success(message, toastOptions)
    else toast.info(message, toastOptions)
  },
}

export function ChatSurfaceProvider({ client, children }: { client: BladeClient; children: ReactNode }) {
  const host = useMemo(() => buildHost(client), [client])
  return (
    <BladeProvider client={client} host={host}>
      <ChatEnvironmentProvider value={environment}>{children}</ChatEnvironmentProvider>
    </BladeProvider>
  )
}

function useBackendEpoch(client: BladeClient): number {
  const [epoch, setEpoch] = useState(0)
  useEffect(() => client.onSocketReplaced(() => setEpoch((current) => current + 1)), [client])
  return epoch
}

export function ExtensionChat(props: ExtensionChatProps) {
  const epoch = useBackendEpoch(useBladeClient())
  if (props.connectedSession) return <ExtensionChatPanel {...props} session={props.connectedSession} error={null} />
  return <ExtensionChatSession key={epoch} {...props} />
}

interface ExtensionChatProps {
  sessionId: string
  connectedSession?: AgentSession
  onBeforeSend: (content: MessageContent) => Promise<MessageContent>
  onCommand: (commandId: string) => void
}

function ExtensionChatSession(props: ExtensionChatProps) {
  const { session, error } = useAgentSession(props.sessionId)
  return <ExtensionChatPanel {...props} session={session} error={error} />
}

function ExtensionChatPanel({
  sessionId, onBeforeSend, onCommand, session, error,
}: ExtensionChatProps & { session: AgentSession | null; error: Error | null }) {
  const store = useMemo(() => ({
    subscribe: (listener: () => void) => session?.subscribe(listener) ?? (() => {}),
    getSnapshot: () => session?.getState().mode ?? null,
  }), [session])
  const sessionMode = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  useEffect(() => {
    if (!session) return
    return session.on("replayMismatch", (event) => {
      event.respond(window.confirm("即将转入自主模式，是否继续？") ? "continue_replay" : "keep_replay")
    })
  }, [session])
  const [modeOverride, setModeOverride] = useState<"planning" | "executing" | null>(null)
  useEffect(() => {
    setModeOverride(null)
  }, [sessionMode])
  const mode = modeOverride ?? sessionMode ?? "executing"
  const source = useSingleSessionSource(session, !session)
  return (
    <SessionSourceProvider source={source}>
      <ChatPanel
        sessionId={sessionId}
        inputLabel="告诉 Blade Agent 在当前页面做什么"
        mode={mode}
        onToggleMode={() => setModeOverride(mode === "planning" ? "executing" : "planning")}
        onBeforeSend={onBeforeSend}
        onCommand={onCommand}
        errorMessage={error ? error.message || "连接失败，请稍后重试" : null}
        classNames={{
          root: "blade-sidepanel-chat",
          assistantText: "blade-sidepanel-assistant-text",
          userMessage: "blade-sidepanel-user-message",
          chatInputRoot: "blade-sidepanel-composer",
        }}
      />
    </SessionSourceProvider>
  )
}

export function ExtensionComposer({
  isBusy,
  onSubmit,
}: {
  isBusy: boolean
  onSubmit: (message: MessageContent, options?: ChatSendOptions) => Promise<boolean>
}) {
  return (
    <ChatInput
      onSend={onSubmit}
      onStop={() => undefined}
      isStreaming={isBusy}
      isStopping={false}
      mode="executing"
      inputLabel="告诉 Blade Agent 在当前页面做什么"
      className="blade-sidepanel-composer border-t"
    />
  )
}
