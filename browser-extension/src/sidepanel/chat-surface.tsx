/**
 * 侧栏的聊天区：agent-react 的聊天面板与富输入，和内置 Web、`<blade-chat>` 同一套组件。
 * 模型选择与推理强度、`/` 菜单、`@` 知识库、技能状态、后台任务、连接器（插件开关）都用富输入基于
 * BladeClient 的默认实现；语音不开（侧栏没有语音配置入口，与原来一致）。
 */
import type { BladeClient, MessageContent } from "@blade-hq/agent-client"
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
import { type ReactNode, useEffect, useMemo, useState } from "react"
import { toast } from "sonner"

/** 成果里的本机地址是沙盒里的服务：在会话的沙盒浏览器里打开，其余链接照常在新标签打开。 */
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

/**
 * 后端地址变了（设置里改了连接地址）：client 会释放旧后端的全部会话并换掉底层连接，聊天区要按新后端
 * 重新连接这个会话，不能留着已释放的实例。
 */
function useBackendEpoch(client: BladeClient): number {
  const [epoch, setEpoch] = useState(0)
  useEffect(() => client.onSocketReplaced(() => setEpoch((current) => current + 1)), [client])
  return epoch
}

export function ExtensionChat(props: ExtensionChatProps) {
  const epoch = useBackendEpoch(useBladeClient())
  return <ExtensionChatSession key={epoch} {...props} />
}

interface ExtensionChatProps {
  sessionId: string
  onBeforeSend: (content: MessageContent) => Promise<MessageContent>
  onCommand: (commandId: string) => void
}

function ExtensionChatSession({
  sessionId,
  onBeforeSend,
  onCommand,
}: ExtensionChatProps) {
  const { session, state, error } = useAgentSession(sessionId)
  // 回放会话里发的话对不上录制内容时由用户决定：不接的话会静默转成真实运行，可能直接操作网页。
  // 与内置 Web 同一个问法（确认框是同步的，回放条的退出不会遇到待定的决定）
  useEffect(() => {
    if (!session) return
    return session.on("replayMismatch", (event) => {
      event.respond(window.confirm("即将转入自主模式，是否继续？") ? "continue_replay" : "keep_replay")
    })
  }, [session])
  // 下一条消息的模式（规划 / 执行）：用户切过就用用户选的，否则跟会话当前的模式
  const [modeOverride, setModeOverride] = useState<"planning" | "executing" | null>(null)
  const sessionMode = state?.mode ?? null
  // 服务端的模式变了（比如确认计划后转入执行）：以服务端为准，丢掉用户上次的切换
  useEffect(() => {
    setModeOverride(null)
  }, [sessionMode])
  const mode = modeOverride ?? sessionMode ?? "executing"
  const source = useSingleSessionSource(session, !session || state === null)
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

/** 还没有会话时的输入框：第一条消息由侧栏建会话、绑定网页后发出。 */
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
