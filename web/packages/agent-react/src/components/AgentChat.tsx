import type {
  AgentSession,
  BladeClient,
  CreateSessionRequest,
  QueuedMessage,
  QueueOperationResult,
  ResultFeedback,
} from "@blade-hq/agent-client/internal"
import {
  BladeApiError,
  canEditQueuedMessage,
  EMPTY_SESSION_QUEUE,
  latestPostChatFollowup,
} from "@blade-hq/agent-client/internal"
import { LockKeyhole } from "lucide-react"
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useBladeClient } from "../context"
import { useAgentSession } from "../hooks/use-agent-session"
import { useReplay } from "../hooks/use-replay"
import { SessionPluginSelector } from "./SessionPluginSelector"
import { SessionQueuePanel } from "./SessionQueuePanel"
import { ReplayBar } from "./ReplayBar"
import { ReplayMismatchPrompt } from "./ReplayMismatchPrompt"
import { isPlanUpdateTool, parsePlanUpdate } from "./PlanUpdateBlock"
import { cn } from "../lib/utils"
import { ChatSurface, themeAttr, type ChatPresentationProps } from "./ChatSurface"
import { latestUserSpeechEntryId, turnNavItemsFromMessages } from "../hooks/use-turn-navigation"
import type { FollowupInteractionEvent } from "./PostChatFollowupBlock"

export interface AgentChatProps extends ChatPresentationProps {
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
  sessionPluginControls?: (sessionId: string) => ReactNode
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
 * 智能体模式的聊天界面：连接（或新建）一个 Blade 会话，渲染消息流与输入框。
 * 状态全部来自 useAgentSession，不依赖任何全局 store。
 */
export function AgentChat(props: AgentChatProps) {
  const client = useBladeClient()
  // attempt 作为会话子树的 key：登录成功后整体重挂载，重新走连接/创建流程
  const [attempt, setAttempt] = useState(0)
  const [needLogin, setNeedLogin] = useState(() => !client.hasToken())

  if (needLogin) {
    return (
      <div
        data-theme={themeAttr(props.theme)}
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
  onUnauthorized,
}: AgentChatProps & { onUnauthorized: () => void }) {
  const client = useBladeClient()
  const [planRevealRevisions, setPlanRevealRevisions] = useState(
    () => new Map<string, number>(),
  )
  const handleSessionConnected = useCallback((connectedSession: AgentSession) => {
    return connectedSession.on("toolResult", ({ toolCall, turn, source }) => {
      if (
        source === "reconnect_replay" ||
        (turn.loop_id || "root") !== "root" ||
        toolCall.status !== "done" ||
        !isPlanUpdateTool(toolCall) ||
        !parsePlanUpdate(toolCall.arguments)
      ) {
        return
      }
      setPlanRevealRevisions((current) => {
        const next = new Map(current)
        next.set(connectedSession.sessionId, (current.get(connectedSession.sessionId) ?? 0) + 1)
        return next
      })
    })
  }, [])
  const { session, state, error } = useAgentSession(sessionId, {
    createOptions,
    onSessionCreated,
    onSessionConnected: handleSessionConnected,
  })
  // 开箱即用的聊天界面自带回放处理：不接的话，用它打开回放会话就是个普通聊天
  // ——看不出在回放、退不出去，说错话还会走"无人监听"兜底静默转成真实运行。
  const replay = useReplay(session)
  const [stopRequested, setStopRequested] = useState(false)
  const [isRevealing, setIsRevealing] = useState(false)
  const [inputText, setInputText] = useState("")
  const [queueNotice, setQueueNotice] = useState<string | null>(null)
  const [queuePendingItemId, setQueuePendingItemId] = useState<string | null>(null)
  // 面板自己上报它是否占位；输入框上两角据此改直角跟它拼成一条轮廓。
  // 不能用"传了 queuePanel 节点"代替——面板在空队列时自己返回 null，
  // 而编辑到一半、那条等待消息被服务端拿走时它仍要显示（保住草稿）。
  const [queuePanelVisible, setQueuePanelVisible] = useState(false)
  const [resultFeedback, setResultFeedback] = useState<ResultFeedback[]>([])
  // rewind / checkout 会把 timeline 整体换掉：目录里那些 entry id 可能已经不在
  // 新的 timeline 上了，导航条目必须当场作废（而不是等新目录回来才换）。
  const [timelineRewrite, setTimelineRewrite] = useState(0)
  const resolvedSessionId = session?.sessionId
  const isViewer = state?.viewerRole === "viewer"
  // 只读身份既看不到队列面板，也不该声明"运行中排队"：两处必须同源，别各写一份。
  const canUseQueue = !isViewer
  const onSessionReadyRef = useRef(onSessionReady)
  const readySessionRef = useRef<AgentSession | null>(null)
  const hasOnSessionReady = onSessionReady !== undefined

  useEffect(() => {
    onSessionReadyRef.current = onSessionReady
  }, [onSessionReady])

  useEffect(() => {
    setResultFeedback([])
    if (!resolvedSessionId || isViewer) return
    let cancelled = false
    void client.sessions.listResultFeedback(resolvedSessionId).then(
      (items) => {
        if (cancelled) return
        setResultFeedback((current) => {
          const merged = new Map(items.map((item) => [item.assistant_entry_id, item]))
          for (const item of current) {
            const fetched = merged.get(item.assistant_entry_id)
            if (!fetched || fetched.updated_at < item.updated_at) {
              merged.set(item.assistant_entry_id, item)
            }
          }
          return [...merged.values()]
        })
      },
      () => {},
    )
    return () => {
      cancelled = true
    }
  }, [client, isViewer, resolvedSessionId])
  const resultFeedbackByEntry = useMemo(
    () => new Map(resultFeedback.map((item) => [item.assistant_entry_id, item])),
    [resultFeedback],
  )
  const handleResultFeedbackSaved = useCallback((saved: ResultFeedback) => {
    setResultFeedback((current) => [
      ...current.filter((item) => item.assistant_entry_id !== saved.assistant_entry_id),
      saved,
    ])
  }, [])

  // 会话就绪后交还实例
  useEffect(() => {
    const handler = onSessionReadyRef.current
    if (!session || !hasOnSessionReady || !handler || readySessionRef.current === session) return
    readySessionRef.current = session
    handler(session)
  }, [session, hasOnSessionReady])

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
    // rewind / checkout 会整体替换 timeline：目录里那些 entry id 可能已经不在
    // 新的 timeline 上了，导航条目必须当场作废，而不是等新目录回来才换。
    const offRewind = session.on("rewind", () => {
      setTimelineRewrite((current) => current + 1)
    })
    return () => {
      offAttach()
      offInsert()
      offRewind()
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

  // 服务端已经说完了（isStreaming 已经是 false），但打字机式显示节流还没把
  // 已到达的内容播完时，输入框也要继续保持"运行中"（可以点停止立即整段显示、
  // 不能直接开始下一轮发送）——不能只看 isStreaming，否则输入框会先于文字
  // 完成而翻回可输入状态，跟屏幕上"还在打字"的观感不一致。
  const isStreaming = (state?.isStreaming ?? false) || isRevealing
  const planRevealRevision = resolvedSessionId
    ? (planRevealRevisions.get(resolvedSessionId) ?? 0)
    : 0
  const isStopping = stopRequested && isStreaming
  const connectError =
    error && !isUnauthorizedError(error)
      ? error.message || "连接失败，请稍后重试"
      : null
  // 回放控制失败（改倍速 / 退出）也要让人看见，否则点了毫无反馈。
  const errorMessage = connectError ?? state?.errorMessage ?? replay.error?.message ?? null

  const handleSend = (text: string): Promise<boolean> => {
    setStopRequested(false)
    // 运行中提交由服务端按会话运行状态决定直接执行还是入队：客户端不挑命令。
    // 是否声明入队要看这个身份有没有队列面板——只读身份看不到等待消息，不能排队。
    return session?.send(text, {
      mode: state?.mode ?? undefined,
      queueWhenRunning: canUseQueue,
    }) ?? Promise.resolve(false)
  }

  const handleStop = () => {
    setStopRequested(true)
    void session?.stop()
  }

  // 队列操作统一收口：进行中的条目禁用按钮，冲突/失败把服务端文案交给面板展示。
  const runQueueCommand = (
    itemId: string | null,
    run: (target: AgentSession) => Promise<QueueOperationResult>,
  ): Promise<QueueOperationResult | null> => {
    if (!session) return Promise.resolve(null)
    if (itemId) setQueuePendingItemId(itemId)
    return run(session).then(
      (result) => {
        setQueuePendingItemId(null)
        setQueueNotice(result.ok ? null : result.message)
        return result
      },
      (failure: unknown) => {
        setQueuePendingItemId(null)
        setQueueNotice(
          failure instanceof Error && failure.message ? failure.message : "队列操作失败",
        )
        return null
      },
    )
  }

  const handleQueueEdit = (item: QueuedMessage, content: string) => {
    // 冲突时面板会保留用户刚改的正文（条目没变就不收起编辑器），这里只负责把
    // 服务端的原因显示出来——同一段文字不该同时出现在输入框和面板里。
    return runQueueCommand(item.id, (target) =>
      target.updateQueuedMessage(item.id, item.version, content),
    ).then((result) => result?.ok ?? false)
  }

  const handleQueueReorder = (orderedIds: string[]) => {
    void runQueueCommand(null, (target) =>
      target.reorderQueuedMessages(target.getState().queue.revision, orderedIds),
    )
  }

  const handleQueueMove = (item: QueuedMessage, delta: -1 | 1) => {
    const items = session?.getState().queue.items ?? []
    const pendingIds = items.filter(canEditQueuedMessage).map((entry) => entry.id)
    const from = pendingIds.indexOf(item.id)
    const to = from + delta
    if (from < 0 || to < 0 || to >= pendingIds.length) return
    const next = [...pendingIds]
    next[from] = pendingIds[to]
    next[to] = item.id
    handleQueueReorder(next)
  }

  return (
    <ChatSurface
      theme={theme}
      onFollowupInteraction={onFollowupInteraction}
      classNames={classNames}
      renderers={renderers}
      slots={slots}
      placeholder={placeholder}
      connection={state?.connection ?? "connecting"}
      banner={
        <>
          {resolvedSessionId && !isViewer && (sessionPluginControls
            ? sessionPluginControls(resolvedSessionId)
            : <SessionPluginSelector client={client} sessionId={resolvedSessionId} />)}
          <ReplayBar
            isReplay={replay.isReplay}
            speed={replay.speed}
            canControl={replay.canControl}
            onSpeedChange={(next) => void replay.setSpeed(next)}
            onExit={() => void replay.exitToAutonomous()}
          />
          <ReplayMismatchPrompt mismatch={replay.mismatch} />
        </>
      }
      errorMessage={errorMessage}
      messages={state?.messages ?? []}
      postChatFollowup={latestPostChatFollowup(state?.turns ?? [])}
      resultFeedbackByEntry={resultFeedbackByEntry}
      onResultFeedbackSaved={handleResultFeedbackSaved}
      isStreaming={isStreaming}
      showPlanUpdates
      planRevealRevision={planRevealRevision}
      queuePanel={
        // 只读身份不能操作队列，藏起来免得每个按钮都弹冲突。
        canUseQueue ? (
          <SessionQueuePanel
            key={resolvedSessionId}
            rootClassName={classNames?.queuePanel}
            snapshot={state?.queue ?? EMPTY_SESSION_QUEUE}
            canDeliver={isStreaming}
            pendingItemId={queuePendingItemId}
            notice={queueNotice}
            onResume={() => void runQueueCommand(null, (target) => target.resumeQueue())}
            onCancel={(item) =>
              void runQueueCommand(item.id, (target) =>
                target.cancelQueuedMessage(item.id, item.version),
              )
            }
            onEdit={handleQueueEdit}
            onRequeue={(content) => runQueueCommand(null, (target) => target.queueMessage(content)).then((result) => result?.ok ?? false)}
            onMove={handleQueueMove}
            onReorder={handleQueueReorder}
            onDeliver={(item) =>
              void runQueueCommand(item.id, (target) =>
                target.deliverQueuedMessage(item.id, item.version),
              )
            }
            onVisibleChange={setQueuePanelVisible}
          />
        ) : undefined
      }
      queuePanelVisible={queuePanelVisible}
      turnNavigation={session ? {
        // 目录的刷新信号是最新一条用户发言：往前翻页补进的更早发言不改变目录的
        // 结尾，不该把正在进行的定位判成过期。
        reloadKey: latestUserSpeechEntryId(state?.turns ?? []),
        rewriteKey: timelineRewrite,
        loadTurnIndex: () => session.loadTurnIndex(),
        locateEntry: (entryId) => session.locateEntry(entryId),
        cancelPendingLocate: () => session.cancelPendingLocate(),
        // 只有静态历史（分享页 / `AgentSession.fromTurns`）才拿已加载窗口兜底：它没有目录接口。
        // 真实会话的 timeline 被重写后窗口里还是旧分支的发言，拿它兜底会把失效的 entry id
        // 重新摆上轨道（内置 Web 同样不给真实会话兜底）。
        fallbackItems: session.isStatic ? turnNavItemsFromMessages(state?.messages ?? []) : undefined,
      } : undefined}
      historyPaging={session && state ? {
        hasOlder: session.hasOlderHistory,
        loading: state.loadingOlder,
        loadOlder: async (beforeCommit) => {
          const before = session.getState().nextBefore
          await session.loadOlderHistory({ beforeCommit })
          return before !== session.getState().nextBefore
        },
      } : undefined}
      isStopping={isStopping}
      onRevealingChange={setIsRevealing}
      isReplay={replay.isReplay}
      inputText={inputText}
      onInputChange={setInputText}
      onSuggestion={setInputText}
      onSend={handleSend}
      onStop={handleStop}
      sessionStatus={state?.status ?? undefined}
      askAnswers={state?.askAnswers}
      onAnswer={(answer, toolCallId, answerData) => {
        void session?.send(answer, {
          mode: state?.mode ?? undefined,
          askUserAnswer: { tool_call_id: toolCallId, ...answerData },
        })
      }}
      // 用 session 自己持有的 id，不是 sessionId prop——后者是可选的，
      // 自动建会话时一直是 undefined，文件卡片会永远不可用。
      sessionId={resolvedSessionId}
      isViewer={isViewer}
    />
  )
}
