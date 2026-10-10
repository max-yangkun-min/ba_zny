import {
  apiFetch,
  getAgentSession,
  listSkillOrgs,
  type MessageContent,
  type MessageContentPart,
  publishSkill,
  sendSessionMessage,
  sessionRegistry,
  sessionsApi,
  skillDisplayName,
  useAgents,
  useDataSources,
  useRuntimeFeaturesStore,
  useSessionHandle,
  useSessionStore,
  useUiBridgeStore,
  useUiStore,
} from "@/agent"
import {
  DiffAttachment,
  QuoteAttachment,
  useCoEditStore,
} from "@agent/collab-editor"
import { useQuery } from "@tanstack/react-query"
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { useLocation, useParams } from "wouter"
import { ResizablePanel, ResizablePanelGroup } from "@blade-hq/ui/composites/resizable"
import { PanelSeparator, useCollapsiblePanel } from "@/components/layout/ResizeHandle"
import { GlobalHeader } from "../components/layout/GlobalHeader"
import { SkillCreatorPanel } from "../components/layout/SkillCreatorPanel"
import { CenterPanel } from "../components/layout/CenterPanel"
import { SkillFlowEditPanel } from "../components/skill-editor/SkillFlowEditPanel"
import { SkillCreatorLeftPanel } from "../components/skill-editor/SkillCreatorLeftPanel"
import { SkillRewindPicker } from "../components/skill-editor/SkillRewindPicker"
import { useSkillInfo } from "../components/skill-editor/skill-info-query"
import { useSkillCreatorStore } from "@/stores/workbench-store"

function appendDiffText(content: MessageContent, diffText: string): MessageContent {
  if (!diffText) {
    return content
  }

  if (typeof content === "string") {
    return content ? `${content}\n\n${diffText}` : diffText
  }

  const parts: MessageContentPart[] = [...content]
  let lastTextIndex = -1

  for (let index = parts.length - 1; index >= 0; index -= 1) {
    if (parts[index]?.type === "text") {
      lastTextIndex = index
      break
    }
  }

  if (lastTextIndex >= 0) {
    const lastTextPart = parts[lastTextIndex]
    if (lastTextPart?.type === "text") {
      parts[lastTextIndex] = {
        ...lastTextPart,
        text: `${lastTextPart.text}\n\n${diffText}`,
      }
    }
    return parts
  }

  parts.push({
    type: "text",
    text: diffText,
  })
  return parts
}

type SkillCreatorWorkspaceProps = {
  sessionId?: string
  initialMessage?: string | null
}

export function SkillCreatorWorkspace({
  sessionId: sessionIdOverride,
  initialMessage: initialMessageOverride,
}: SkillCreatorWorkspaceProps = {}) {
  const [, setLocation] = useLocation()
  const { id } = useParams()
  const sessionId = sessionIdOverride ?? id

  const embedMode = new URLSearchParams(window.location.search).get("embed") === "1"

  // Get skill info from session
  const { data: skillInfo, isLoading: skillInfoLoading } = useSkillInfo(sessionId)
  const { data: sessionInfo } = useQuery({
    queryKey: ["session", sessionId, "skill-creator"],
    queryFn: () => sessionsApi.getSession(sessionId!),
    enabled: !!sessionId && initialMessageOverride === undefined,
  })
  // 「编辑已有 skill」会话（从市场拉取现成内容来改）用编辑导向的开场白，避免那句
  // 面向新建的「请开始引导我创建一个 skill。」误导 agent 从零重写。
  // 编辑模式优先于上游传入的 override——SolutionShell 总会把 solution 的默认开场白
  // （面向新建的「请开始引导我创建一个 skill。」）作为 initialMessageOverride 传进来，
  // 所以编辑已有 skill 时必须用编辑版盖掉它。
  const editingExisting = skillInfo?.editing_existing === true
  const initialMessage =
    initialMessageOverride === null
      ? // 调用方显式传 null = 主动抑制开场白（如预览/嵌入场景），尊重它，不要被编辑模式盖掉。
        null
      : editingExisting
        ? "我想修改这个已有的 skill。请先查看 skill_data/ 里的现有内容（先运行 `tree -L 3 .` 再读 SKILL.md），了解当前设计后，再问我想改哪里，不要从零重写。"
        : (initialMessageOverride ?? sessionInfo?.solution?.initial_message ?? null)

  const skillName =
    skillDisplayName({
      skill_id: skillInfo?.skill_id,
      display_name: skillInfo?.display_name,
    }) || "SKILL"
  const pendingDiffMap = useCoEditStore((state) => state.pendingDiffs)
  const diffStatus = useCoEditStore((state) => state.diffStatus)
  const pendingQuotes = useCoEditStore((state) => state.pendingQuotes)
  const removeDiff = useCoEditStore((state) => state.removeDiff)
  const removeQuote = useCoEditStore((state) => state.removeQuote)
  const clearDiffs = useCoEditStore((state) => state.clearDiffs)
  const clearQuotes = useCoEditStore((state) => state.clearQuotes)
  const finalizeSentDiffs = useCoEditStore((state) => state.finalizeSentDiffs)
  const finalizeSentQuotes = useCoEditStore((state) => state.finalizeSentQuotes)
  const resetDiffStatus = useCoEditStore((state) => state.resetDiffStatus)
  const pendingDiffs = useMemo(() => Object.values(pendingDiffMap), [pendingDiffMap])

  // Track initialization per session to prevent StrictMode double-execution
  const initializedSessionRef = useRef<string | null>(null)
  const coEditSessionRef = useRef<string | null>(null)
  // 快照「是否新会话」：本 effect 因等待 skillInfo 会 re-run，只在第一次进来时读一次
  // sessionRegistry.hasAutoStart 并锁定，重跑时不再重读。
  const autoStartRef = useRef<{ session: string; value: boolean } | null>(null)

  // Initialize session and trigger the first assistant reply on mount
  useEffect(() => {
    if (!sessionId || initializedSessionRef.current === sessionId) return

    const sessionStore = useSessionStore.getState()
    // 只在本 session 第一次进来时读 fresh 标记并锁定，effect 因 skillInfo 到达而重跑时不丢发送资格。
    if (autoStartRef.current?.session !== sessionId) {
      autoStartRef.current = { session: sessionId, value: sessionRegistry.hasAutoStart(sessionId) }
    }
    const shouldAutoStart = autoStartRef.current.value
    sessionStore.setMode(sessionId, "executing")
    sessionStore.setActiveSession(sessionId)

    // 先等 skillInfo settle（成功或失败）再决定开场白——它决定是否用编辑版盖掉 override。
    // 用 isLoading 而非 data===undefined：查询失败时 data 也是 undefined，但此时应降级
    // 按「非编辑」继续（发默认开场白 + 执行下方 pending-files/extract），不能永久卡住。
    if (shouldAutoStart && skillInfoLoading) {
      return
    }
    // 非 override 情况下还要等 sessionInfo 拿 solution 的默认开场白。
    if (shouldAutoStart && initialMessageOverride === undefined && sessionInfo === undefined) {
      return
    }

    initializedSessionRef.current = sessionId

    // 真正发送时才领取资格：等待详情期间首屏加载完成、离开再回来都不会丢失或重复。
    if (shouldAutoStart && initialMessage && sessionRegistry.consumeAutoStart(sessionId)) {
      const storageKey = `pending_files:${sessionId}`
      const raw = sessionStorage.getItem(storageKey)
      sessionStorage.removeItem(storageKey)

      let message: MessageContent = initialMessage
      if (raw) {
        try {
          const fileNames = JSON.parse(raw) as string[]
          if (fileNames.length > 0) {
            const parts: MessageContentPart[] = [
              { type: "text" as const, text: initialMessage },
              ...fileNames.map((name) => ({
                type: "text" as const,
                text: `[附件: ${name}] 已上传到工作区路径: ./${name}`,
              })),
            ]
            message = parts
          }
        } catch {
          // ignore parse error
        }
      }

      void sendSessionMessage(sessionId, message, "executing")
    }

    // 从 localStorage 恢复"提取技能"传递的上下文和补充要求（跨窗口）
    const extractKey = `extract_skill:${sessionId}`
    const extractRaw = localStorage.getItem(extractKey)
    if (extractRaw) {
      localStorage.removeItem(extractKey)
      try {
        const data = JSON.parse(extractRaw) as {
          context?: { label: string; content: string }
          draftAppend?: string | null
        }
        const bridgeStore = useUiBridgeStore.getState()
        if (data.context) {
          bridgeStore.addPendingContext(sessionId, data.context)
        }
        if (data.draftAppend) {
          bridgeStore.addDraftAppend(sessionId, data.draftAppend)
        }
      } catch {
        // ignore parse error
      }
    }
  }, [initialMessage, initialMessageOverride, sessionId, sessionInfo, skillInfoLoading])

  useEffect(() => {
    if (!sessionId) return

    const handleDebugShortcut = (event: KeyboardEvent) => {
      if (!event.altKey || !event.shiftKey || event.ctrlKey || event.metaKey || event.code !== "KeyD") {
        return
      }
      event.preventDefault()
      if (!event.repeat) {
        window.open(`/debug/${sessionId}`, "_blank", "noopener")
      }
    }

    window.addEventListener("keydown", handleDebugShortcut)
    return () => {
      window.removeEventListener("keydown", handleDebugShortcut)
    }
  }, [sessionId])

  useEffect(() => {
    const previousSessionId = coEditSessionRef.current
    if (previousSessionId === null || previousSessionId !== sessionId) {
      clearDiffs()
      clearQuotes()
    }
    coEditSessionRef.current = sessionId ?? null
  }, [clearDiffs, clearQuotes, sessionId])

  // 回复结束 / 出错时结算协同编辑的待发修改：订阅会话实例的语义事件（实例由聊天视图持有）。
  const session = useSessionHandle(sessionId)
  useEffect(() => {
    if (!session) {
      return
    }

    const offChatEnd = session.on("chatEnd", ({ status }) => {
      const succeeded = status === "completed" || status === "paused"
      if (succeeded) {
        finalizeSentDiffs()
        finalizeSentQuotes()
      } else {
        resetDiffStatus()
      }
    })
    const offError = session.on("error", () => {
      resetDiffStatus()
    })
    return () => {
      offChatEnd()
      offError()
    }
  }, [finalizeSentDiffs, finalizeSentQuotes, resetDiffStatus, session])

  const renderAttachments = useCallback(() => {
    if (pendingDiffs.length === 0 && pendingQuotes.length === 0) {
      return null
    }

    return (
      <div className="flex flex-col gap-3">
        {pendingDiffs.length > 0 && (
          <DiffAttachment
            diffs={pendingDiffs}
            onRemove={removeDiff}
            isSending={diffStatus === "sending"}
          />
        )}
        {pendingQuotes.length > 0 && (
          <QuoteAttachment quotes={pendingQuotes} onRemove={removeQuote} />
        )}
      </div>
    )
  }, [diffStatus, pendingDiffs, pendingQuotes, removeDiff, removeQuote])

  const onBeforeSend = useCallback((content: MessageContent): MessageContent => {
    // 可视化预填的那句话发出去就用完了：之后重新挂载对话框不该再把它填回来
    useSkillCreatorStore.setState({ chatDraft: null })
    const coEditStore = useCoEditStore.getState()
    const diffText = coEditStore.serializeDiffsForAgent()
    const quotesText = coEditStore.serializeQuotesForAgent()

    if (!diffText && !quotesText) {
      return content
    }

    if (diffText || quotesText) {
      coEditStore.markSending()
    }
    return appendDiffText(appendDiffText(content, quotesText), diffText)
  }, [])

  const rightPanelCollapsed = useUiStore((s) => s.rightPanelCollapsed)
  const setRightPanelCollapsed = useUiStore((s) => s.setRightPanelCollapsed)
  const [isMiddlePanelResizing, setIsMiddlePanelResizing] = useState(false)
  // 面板常驻挂载，用折叠代替条件卸载才有过渡可言——跟 AppShell.tsx 右侧面板同一个修法。
  const middlePanel = useCollapsiblePanel({
    panelId: "skill-creator-middle",
    open: !rightPanelCollapsed,
    onOpenChange: (open) => setRightPanelCollapsed(!open),
  })
  const checkpointsEnabled = useRuntimeFeaturesStore((s) => s.checkpointsEnabled)
  // 可视化里「让助手改这一步」往对话框预填的一句话
  const storedDraft = useSkillCreatorStore((s) => s.chatDraft)
  const chatDraft = storedDraft?.sessionId === sessionId ? storedDraft : null
  // 可视化「人工编辑」时右栏换成节点表单；对话组件保持挂载，只是收起
  const flowEditing = useSkillCreatorStore((s) => s.flowEdit !== null && s.flowEdit.sessionId === sessionId)
  const [rewindOpen, setRewindOpen] = useState(false)
  const [rewindAnchor, setRewindAnchor] = useState<DOMRect | null>(null)

  if (!sessionId) {
    return (
      <div className="studio flex h-screen items-center justify-center bg-background">
        <div className="text-center">
          <p className="text-lg font-medium mb-4">Missing session parameter</p>
          <button
            type="button"
            onClick={() => setLocation("/chat")}
            className="rounded px-4 py-2 bg-primary text-primary-foreground transition-colors duration-[120ms] ease-out hover:bg-[hsl(var(--swf-primary-hover))]"
          >
            Back to home
          </button>
        </div>
      </div>
    )
  }

  // In embed mode, only show center panel
  if (embedMode) {
    return (
      <div className="studio flex h-screen flex-col bg-background">
        <div className="min-h-0 flex-1">
          <CenterPanel
            renderAttachments={renderAttachments}
            onBeforeSend={onBeforeSend}
            chatInputLabel="技能编辑对话输入框"
          />
        </div>
      </div>
    )
  }

  return (
    <div className="studio flex h-screen flex-col bg-background">
      <GlobalHeader />
      <div className="min-h-0 flex-1">
        <ResizablePanelGroup
          orientation="horizontal"
          className="h-full"
          onLayoutChanged={middlePanel.onLayoutChanged}
        >
          <ResizablePanel style={{ overflow: "hidden" }} defaultSize="18%" minSize="16%" collapsible>
            <SkillCreatorLeftPanel sessionId={sessionId} skillName={skillName} />
          </ResizablePanel>
          <PanelSeparator
            disableDoubleClick
            disabled={rightPanelCollapsed}
            onDragging={setIsMiddlePanelResizing}
          />
          <ResizablePanel
            id="skill-creator-middle"
            panelRef={middlePanel.panelRef}
            data-motion-panel={isMiddlePanelResizing ? undefined : "true"}
            style={{ overflow: "hidden" }}
            defaultSize="42%"
            minSize="24%"
            collapsedSize={0}
            collapsible
          >
            {rightPanelCollapsed ? null : <SkillCreatorPanel />}
          </ResizablePanel>
          <PanelSeparator
            disableDoubleClick
            disabled={rightPanelCollapsed}
            onDragging={setIsMiddlePanelResizing}
          />
          <ResizablePanel style={{ overflow: "hidden" }} defaultSize="40%" minSize="28%">
            {flowEditing && sessionId ? <SkillFlowEditPanel sessionId={sessionId} /> : null}
            <div className={flowEditing ? "hidden" : "h-full"}>
              <CenterPanel
                renderAttachments={renderAttachments}
                onBeforeSend={onBeforeSend}
                chatInputLabel="技能编辑对话输入框"
                initialDraft={chatDraft?.text}
                initialDraftKey={chatDraft?.key}
                {...(checkpointsEnabled
                  ? {
                      onDoubleEscape: (rect: DOMRect | null) => {
                        setRewindAnchor(rect)
                        setRewindOpen(true)
                      },
                      composerHint: "连按两次 Esc，回到之前的某一步",
                    }
                  : {})}
              />
            </div>
          </ResizablePanel>
        </ResizablePanelGroup>
      </div>
      {checkpointsEnabled && rewindOpen && (
        <SkillRewindPicker
          sessionId={sessionId}
          anchorRect={rewindAnchor}
          onClose={() => setRewindOpen(false)}
        />
      )}
    </div>
  )
}
