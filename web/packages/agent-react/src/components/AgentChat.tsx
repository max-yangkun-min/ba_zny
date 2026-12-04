import type { AgentSession, BladeClient, CreateSessionRequest } from "@blade-hq/agent-client/internal"
import { BladeApiError, isReadOnlySession } from "@blade-hq/agent-client/internal"
import { LockKeyhole } from "lucide-react"
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react"
import type { PlanAgentActions } from "../chat/plan/presentation"
import { ChatPanel } from "../chat/ChatPanel"
import type { ChatPresentationProps } from "../chat/customization"
import type { FollowupInteractionEvent } from "../chat/followup-interaction"
import { type ChatEnvironment, ChatEnvironmentProvider } from "../chat/runtime/environment"
import { RichInputServicesProvider, useRichInputServices } from "../chat/runtime/input-services"
import type { ConnectorSections } from "./connector-panel-types"
import { SessionSourceProvider, useSingleSessionSource } from "../chat/runtime/session-source"
import { BladeProvider, useBladeClient, useBladeHost } from "../context"
import { useAgentSession } from "../hooks/use-agent-session"
import { useReplay } from "../hooks/use-replay"
import { cn } from "../lib/utils"
import { ReplayMismatchPrompt } from "./ReplayMismatchPrompt"
import { SessionPluginSelector } from "./SessionPluginSelector"

export interface AgentChatProps extends ChatPresentationProps {
  /** Controls sections of the composer connector panel in embedded chat. */
  connectorSections?: ConnectorSections
  /** follow-up、成果和评分交互；SDK 不绑定任何分析厂商。 */
  onFollowupInteraction?: (event: FollowupInteractionEvent) => void
  /** 连接既有会话；不传则按 createOptions 自动新建。 */
  sessionId?: string
  createOptions?: CreateSessionRequest
  /** 自动创建出的 sessionId 通过此回调交还调用方持有。 */
  onSessionCreated?: (sessionId: string) => void
  /** 会话连接完成后回调（页面协作场景拿 AgentSession 实例用）。 */
  onSessionReady?: (session: AgentSession) => void
  /** 智能体下发给宿主页面的指令处理器（action → handler）。 */
  commands?: Record<string, (data: unknown) => void>
  /** 覆盖默认会话插件选择器。 */
  /** Session-scoped lookup and authorized read-only viewer for bound executions. */
  planAgentActions?: (sessionId: string) => PlanAgentActions | undefined
  sessionPluginControls?: (sessionId: string) => ReactNode
}

function isUnauthorizedError(error: Error | null): boolean {
  return error instanceof BladeApiError && error.status === 401
}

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
 * 智能体模式的聊天界面：连接（或新建）一个 Blade 会话，渲染消息流与输入框。
 * 状态全部来自 useAgentSession，不依赖任何全局 store。
 */
export function AgentChat(props: AgentChatProps) {
  const client = useBladeClient()
  const [attempt, setAttempt] = useState(0)
  const [needLogin, setNeedLogin] = useState(() => !client.hasToken())

  if (needLogin) {
    return (
      <div
        data-theme={props.theme}
        part="root"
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

  return <ChatSessionView key={attempt} {...props} onUnauthorized={() => setNeedLogin(true)} />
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
  onFollowupInteraction,
  sessionPluginControls,
  connectorSections,
  planAgentActions,
  onUnauthorized,
}: AgentChatProps & { onUnauthorized: () => void }) {
  const client = useBladeClient()
  const host = useBladeHost()
  const inputServices = useRichInputServices()
  const services = useMemo(() => connectorSections ? { ...inputServices, connectorSections } : inputServices, [inputServices, connectorSections])
  const { session, state, error } = useAgentSession(sessionId, {
    createOptions,
    onSessionCreated,
  })
  const replay = useReplay(session)
  const [notice, setNotice] = useState<string | null>(null)
  const source = useSingleSessionSource(session, !session || state === null)
  const resolvedSessionId = session?.sessionId
  const isViewer = state ? isReadOnlySession(state) : false
  const replaySpeed = state?.replay?.speed
  const replaying = state?.replay?.isReplay
  // biome-ignore lint/correctness/useExhaustiveDependencies: 这几个值只作为清除时机
  useEffect(() => {
    setNotice(null)
  }, [resolvedSessionId, replaySpeed, replaying])
  const onSessionReadyRef = useRef(onSessionReady)
  const readySessionRef = useRef<AgentSession | null>(null)
  const hasOnSessionReady = onSessionReady !== undefined

  useEffect(() => {
    onSessionReadyRef.current = onSessionReady
  }, [onSessionReady])

  useEffect(() => {
    const handler = onSessionReadyRef.current
    if (!session || !hasOnSessionReady || !handler || readySessionRef.current === session) return
    readySessionRef.current = session
    handler(session)
  }, [session, hasOnSessionReady])

  useEffect(() => {
    if (isUnauthorizedError(error)) {
      onUnauthorized()
    }
  }, [error, onUnauthorized])

  useEffect(() => {
    if (!session || !commands) return
    const unsubscribes = Object.entries(commands).map(([action, handler]) =>
      session.onCommand(action, (payload) => handler(payload)),
    )
    return () => {
      for (const unsubscribe of unsubscribes) unsubscribe()
    }
  }, [session, commands])

  const environment = useMemo<ChatEnvironment>(
    () => ({
      getPlanAgentActions: planAgentActions,
      notify: (kind, message) => {
        setNotice(kind === "error" ? message : null)
      },
    }),
    [planAgentActions],
  )
  const connectError =
    error && !isUnauthorizedError(error)
      ? error.message || "连接失败，请稍后重试"
      : null

  const sessionClient = resolvedSessionId && createOptions?.anonymous && !client.options.anonymousSessionId
    ? client.forAnonymousSession(resolvedSessionId)
    : client
  return (
    <BladeProvider client={sessionClient} host={host}>
    <SessionSourceProvider source={source}>
      <ChatEnvironmentProvider value={environment}>
        <RichInputServicesProvider value={services}>
          <ChatPanel
            sessionId={resolvedSessionId ?? ""}
            theme={theme}
            classNames={classNames}
            renderers={renderers}
            header={slots?.header}
            footer={slots?.footer}
            emptyState={slots?.emptyState}
            placeholder={placeholder}
            onFollowupInteraction={onFollowupInteraction}
            errorMessage={connectError ?? replay.error?.message ?? notice}
            onExitReplay={() => void replay.exitToAutonomous()}
            banner={
              <>
                {resolvedSessionId && !isViewer && (sessionPluginControls
                  ? sessionPluginControls(resolvedSessionId)
                  : (client.options.anonymousSessionId || createOptions?.anonymous ? null : <SessionPluginSelector client={client} sessionId={resolvedSessionId} />))}
                <ReplayMismatchPrompt mismatch={replay.mismatch} />
              </>
            }
          />
        </RichInputServicesProvider>
      </ChatEnvironmentProvider>
    </SessionSourceProvider>
    </BladeProvider>
  )
}
