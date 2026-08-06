import type { AgentSession, BladeClient, CreateSessionRequest } from "@blade-hq/agent-client"
import { BladeApiError } from "@blade-hq/agent-client"
import { CircleAlert, LockKeyhole } from "lucide-react"
import { useEffect, useState, type ReactNode } from "react"
import { useBladeClient } from "../context"
import { useAgentSession } from "../hooks/use-agent-session"
import { cn } from "../lib/utils"
import { ChatInput } from "./ChatInput"
import { ConnectionBanner } from "./ConnectionBanner"
import { MessageList } from "./MessageList"
import type { ToolCallRenderer } from "./ToolCallBlock"

export interface ChatViewClassNames {
  root?: string
  banner?: string
  messageList?: string
  chatInput?: string
}

export interface ChatViewRenderers {
  /** 自定义工具调用渲染；返回 null 走默认渲染。 */
  toolCall?: ToolCallRenderer
}

export interface ChatViewSlots {
  /** 消息列表上方的自定义区域。 */
  header?: ReactNode
  /** 无消息时的空状态。 */
  emptyState?: ReactNode
  /** 输入框下方的自定义区域。 */
  footer?: ReactNode
}

export interface ChatViewProps {
  /** 连接既有会话；不传则按 createOptions 自动新建。 */
  sessionId?: string
  createOptions?: CreateSessionRequest
  /** 自动创建出的 sessionId 通过此回调交还调用方持有。 */
  onSessionCreated?: (sessionId: string) => void
  /** 会话连接完成后回调（页面协作场景拿 AgentSession 实例用）。 */
  onSessionReady?: (session: AgentSession) => void
  /** 智能体下发给宿主页面的指令处理器（action → handler）。 */
  commands?: Record<string, (data: unknown) => void>
  classNames?: ChatViewClassNames
  renderers?: ChatViewRenderers
  slots?: ChatViewSlots
  placeholder?: string
  /** 配色主题，默认浅色。宿主已经在祖先元素上写了 data-theme 时不用传。 */
  theme?: "light" | "dark"
}

/** 主题落到聊天根节点上：深色变量挂在 [data-theme="dark"] 上，由它继承给整棵子树。 */
function themeAttr(theme: ChatViewProps["theme"]): "dark" | undefined {
  return theme === "dark" ? "dark" : undefined
}

function isUnauthorizedError(error: Error | null): boolean {
  return error instanceof BladeApiError && error.status === 401
}

/** 登录引导卡片：未持有令牌或令牌失效时展示，按钮走弹窗授权。 */
function LoginCard({ client, onLoggedIn }: { client: BladeClient; onLoggedIn: () => void }) {
  const [loggingIn, setLoggingIn] = useState(false)
  const [loginError, setLoginError] = useState<string | null>(null)

  const handleLogin = async () => {
    setLoggingIn(true)
    setLoginError(null)
    try {
      await client.login()
      onLoggedIn()
    } catch (error) {
      setLoginError(error instanceof Error && error.message ? error.message : "登录失败，请重试")
    } finally {
      setLoggingIn(false)
    }
  }

  return (
    <div className="blade-chat-login flex flex-1 items-center justify-center p-6">
      <div className="flex w-full max-w-sm flex-col items-center gap-4 rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-6 py-8 text-center">
        <LockKeyhole size={28} className="text-[hsl(var(--muted-foreground))]" />
        <div className="text-base font-medium text-[hsl(var(--foreground))]">需要登录后使用</div>
        <div className="text-sm text-[hsl(var(--muted-foreground))]">
          登录后即可与智能体对话，你的会话内容仅自己可见。
        </div>
        <button
          type="button"
          onClick={handleLogin}
          disabled={loggingIn}
          className="w-full rounded-lg bg-[hsl(var(--primary))] px-4 py-2 text-sm font-semibold text-[hsl(var(--primary-foreground))] transition-opacity hover:opacity-90 disabled:opacity-60"
        >
          {loggingIn ? "登录中…" : "登录"}
        </button>
        {loginError && <div className="text-xs text-[hsl(var(--destructive))]">{loginError}</div>}
      </div>
    </div>
  )
}

/**
 * 开箱即用的聊天界面：连接（或新建）一个会话，渲染消息流与输入框。
 * 状态全部来自 useAgentSession，不依赖任何全局 store。
 */
export function ChatView(props: ChatViewProps) {
  const client = useBladeClient()
  // attempt 作为会话子树的 key：登录成功后整体重挂载，重新走连接/创建流程
  const [attempt, setAttempt] = useState(0)
  const [needLogin, setNeedLogin] = useState(() => !client.hasToken())

  if (needLogin) {
    return (
      <div
        data-theme={themeAttr(props.theme)}
        className={cn("blade-chat flex min-h-0 flex-1 flex-col", props.classNames?.root)}
      >
        <LoginCard
          client={client}
          onLoggedIn={() => {
            setNeedLogin(false)
            setAttempt((value) => value + 1)
          }}
        />
      </div>
    )
  }

  return (
    <ChatSessionView key={attempt} {...props} onUnauthorized={() => setNeedLogin(true)} />
  )
}

function ChatSessionView({
  sessionId,
  createOptions,
  onSessionCreated,
  onSessionReady,
  commands,
  classNames,
  renderers,
  slots,
  placeholder,
  theme,
  onUnauthorized,
}: ChatViewProps & { onUnauthorized: () => void }) {
  const { session, state, error } = useAgentSession(sessionId, {
    createOptions,
    onSessionCreated,
  })
  const [stopRequested, setStopRequested] = useState(false)
  const [inputText, setInputText] = useState("")

  // 会话就绪后交还实例
  useEffect(() => {
    if (session) {
      onSessionReady?.(session)
    }
  }, [session, onSessionReady])

  // session.attach() / insertText() 注入到输入框：页面把业务数据（如地图选中
  // 的点位）塞进输入框，随下一条消息发给智能体。
  useEffect(() => {
    if (!session) return
    const offAttach = session.on("attachRequested", ({ label, content }) => {
      setInputText((prev) => `${prev ? `${prev}\n\n` : ""}[${label}]\n${content}`)
    })
    const offInsert = session.on("insertTextRequested", ({ text }) => {
      setInputText((prev) => prev + text)
    })
    return () => {
      offAttach()
      offInsert()
    }
  }, [session])

  // 令牌失效（401）时回到登录引导
  useEffect(() => {
    if (isUnauthorizedError(error)) {
      onUnauthorized()
    }
  }, [error, onUnauthorized])

  // 注册宿主页面指令：卸载或 commands 变化时反注册
  useEffect(() => {
    if (!session || !commands) return
    const unsubscribes = Object.entries(commands).map(([action, handler]) =>
      session.onCommand(action, (payload) => handler(payload)),
    )
    return () => {
      for (const unsubscribe of unsubscribes) unsubscribe()
    }
  }, [session, commands])

  const isStreaming = state?.isStreaming ?? false
  const isStopping = stopRequested && isStreaming
  const connectError =
    error && !isUnauthorizedError(error)
      ? error.message || "连接失败，请稍后重试"
      : null
  const errorMessage = connectError ?? state?.errorMessage ?? null

  const handleSend = (text: string): Promise<boolean> => {
    setStopRequested(false)
    return session?.send(text, { mode: state?.mode ?? undefined }) ?? Promise.resolve(false)
  }

  const handleStop = () => {
    setStopRequested(true)
    void session?.stop()
  }

  return (
    <div
      data-theme={themeAttr(theme)}
      className={cn(
        "blade-chat flex min-h-0 flex-1 flex-col overflow-hidden",
        classNames?.root,
      )}
    >
      <ConnectionBanner
        connection={state?.connection ?? "connecting"}
        className={classNames?.banner}
      />
      {/* 出错条的配色由 .blade-chat-error-bar 的 --destructive 变量给，别写死 red-*：
          Tailwind 的 dark: 变体跟的是系统偏好，会和 data-theme 主题打架。 */}
      {errorMessage && (
        <div className="blade-chat-error-bar flex items-start gap-2 border-b px-4 py-3 text-sm">
          <CircleAlert size={16} className="mt-0.5 shrink-0" />
          <span>{errorMessage}</span>
        </div>
      )}
      {slots?.header}
      <MessageList
        messages={state?.messages ?? []}
        isStreaming={isStreaming}
        sessionStatus={state?.status ?? undefined}
        askAnswers={state?.askAnswers}
        onAnswer={(answer, toolCallId, answerData) => {
          void session?.send(answer, {
            mode: state?.mode ?? undefined,
            askUserAnswer: { tool_call_id: toolCallId, ...answerData },
          })
        }}
        toolCallRenderer={renderers?.toolCall}
        emptyState={slots?.emptyState}
        className={classNames?.messageList}
        // 用 session 自己持有的 id，不是 sessionId prop——后者是可选的，
        // 自动建会话时一直是 undefined，文件卡片会永远不可用。
        sessionId={session?.sessionId}
      />
      <ChatInput
        value={inputText}
        onValueChange={setInputText}
        onSend={handleSend}
        onStop={handleStop}
        isStreaming={isStreaming}
        isStopping={isStopping}
        placeholder={placeholder}
        className={classNames?.chatInput}
      />
      {slots?.footer}
    </div>
  )
}
