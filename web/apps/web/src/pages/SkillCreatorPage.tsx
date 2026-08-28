import {
  apiFetch,
  getSocket,
  listSkillOrgs,
  type MessageContent,
  type MessageContentPart,
  publishSkill,
  sessionsApi,
  skillDisplayName,
  useAgents,
  useChatStore,
  useDataSources,
  useRuntimeFeaturesStore,
  useSessionStore,
  useToolProviders,
  useUiBridgeStore,
  useUiStore,
} from "@/agent"
import {
  DiffAttachment,
  QuoteAttachment,
  useCoEditStore,
} from "@agent/collab-editor"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { ChevronDown, ChevronRight, Search, Database, Wrench, Bot, Check, Plus, Minus, X, Upload, FlaskConical, Hammer } from "lucide-react"
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react"
import { useLocation, useParams } from "wouter"
import {
  type ImperativePanelHandle,
  Panel,
  PanelGroup,
} from "react-resizable-panels"
import { ResizeHandle } from "@/components/layout/ResizeHandle"
import { toast } from "sonner"
import { GlobalHeader } from "../components/layout/GlobalHeader"
import { SkillCreatorPanel } from "../components/layout/SkillCreatorPanel"
import { CenterPanel } from "../components/layout/CenterPanel"
import { SkillRewindPicker } from "../components/skill-editor/SkillRewindPicker"
import { WorkspaceFilesPanel } from "../components/workspace/WorkspaceFilesPanel"
import { useSkillCreatorStore } from "../stores/skill-creator-store"

type ResourceCategoryKey = "database" | "knowledge" | "tools" | "agent" | "env"

type ResourceItem = {
  id: string
  name: string
  description?: string
  tags?: string[]
  config?: Record<string, unknown>
  [key: string]: unknown
}

type ResourceCategoryConfig = {
  key: ResourceCategoryKey
  icon: ReactNode
  label: string
  colorClass: string
  items: ResourceItem[]
  apiType: string // Type to send to API: 'datasource', 'knowledge', 'tools', 'agent'
}

type SkillInfoResources = {
  datasource: Array<{ id: string; name?: string; [key: string]: unknown }>
  knowledge: Array<{ id: string; name?: string; [key: string]: unknown }>
  tools: Array<{ id: string; name?: string; [key: string]: unknown }>
  agent: Array<{ id: string; name?: string; [key: string]: unknown }>
}

function buildResourceAddedKey(resourceType: string, resourceId: string) {
  return `${resourceType}::${resourceId}`
}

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
  const { data: skillInfo, isLoading: skillInfoLoading } = useQuery({
    queryKey: ["sessions", sessionId, "skill-info"],
    queryFn: async () => {
      const response = await apiFetch(`/api/sessions/${encodeURIComponent(sessionId!)}/skill-info`)
      return response as {
        skill_id?: string
        display_name?: string
        description?: string
        editing_existing?: boolean
      } | null
    },
    enabled: !!sessionId,
  })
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
  // 快照「是否新会话」：setActiveSession 会异步清掉 fresh 标记，而本 effect 因等待
  // skillInfo 会 re-run，若每次重读 isFreshSession，重跑时标记已被清就再也不发送开场白。
  const autoStartRef = useRef<{ session: string; value: boolean } | null>(null)

  // Initialize session and trigger the first assistant reply on mount
  useEffect(() => {
    if (!sessionId || initializedSessionRef.current === sessionId) return

    const sessionStore = useSessionStore.getState()
    // 只在本 session 第一次进来时读 isFreshSession 并锁定，避免下面 setActiveSession
    // 异步清掉 fresh 标记后、effect 因 skillInfo 到达而重跑时把发送资格丢掉。
    if (autoStartRef.current?.session !== sessionId) {
      autoStartRef.current = { session: sessionId, value: sessionStore.isFreshSession(sessionId) }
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

    if (shouldAutoStart && initialMessage) {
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

      getSocket().send(sessionId, message, "executing")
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

  useEffect(() => {
    if (!sessionId) {
      return
    }

    const socket = getSocket()
    const handleChatEnd = (data?: { session_id?: string; status?: string }) => {
      if (!data?.session_id || data.session_id === sessionId) {
        const status = data?.status ?? "completed"
        const succeeded = status === "completed" || status === "paused"
        if (succeeded) {
          finalizeSentDiffs()
          finalizeSentQuotes()
        } else {
          resetDiffStatus()
        }
      }
    }
    const handleSystemError = (data?: { session_id?: string }) => {
      if (!data?.session_id || data.session_id === sessionId) {
        resetDiffStatus()
      }
    }

    socket.on("chat:end", handleChatEnd)
    socket.on("system:error", handleSystemError)
    return () => {
      socket.off("chat:end", handleChatEnd)
      socket.off("system:error", handleSystemError)
    }
  }, [finalizeSentDiffs, finalizeSentQuotes, resetDiffStatus, sessionId])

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
  const middlePanelRef = useRef<ImperativePanelHandle | null>(null)
  const [isMiddlePanelResizing, setIsMiddlePanelResizing] = useState(false)
  // 面板常驻挂载，用折叠代替条件卸载才有过渡可言——跟 AppShell.tsx 右侧面板同一个修法。
  useLayoutEffect(() => {
    const panel = middlePanelRef.current
    if (!panel) return
    if (rightPanelCollapsed) {
      panel.collapse()
    } else {
      panel.expand()
    }
  }, [rightPanelCollapsed])
  const checkpointsEnabled = useRuntimeFeaturesStore((s) => s.checkpointsEnabled)
  const [rewindOpen, setRewindOpen] = useState(false)
  const [rewindAnchor, setRewindAnchor] = useState<DOMRect | null>(null)

  if (!sessionId) {
    return (
      <div className="studio flex h-screen items-center justify-center bg-[hsl(var(--background))]">
        <div className="text-center">
          <p className="text-lg font-medium mb-4">Missing session parameter</p>
          <button
            type="button"
            onClick={() => setLocation("/chat")}
            className="rounded px-4 py-2 bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))] transition-colors duration-[120ms] ease-out hover:bg-[hsl(var(--swf-primary-hover))]"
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
      <div className="studio flex h-screen flex-col bg-[hsl(var(--background))]">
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
    <div className="studio flex h-screen flex-col bg-[hsl(var(--background))]">
      <GlobalHeader />
      <div className="min-h-0 flex-1">
        <PanelGroup direction="horizontal" className="h-full">
          <Panel defaultSize={18} minSize={16} collapsible>
            <SkillCreatorLeftPanel sessionId={sessionId} skillName={skillName} />
          </Panel>
          <ResizeHandle
            disabled={rightPanelCollapsed}
            tabIndex={rightPanelCollapsed ? -1 : 0}
            onDragging={setIsMiddlePanelResizing}
          />
          <Panel
            ref={middlePanelRef}
            className={isMiddlePanelResizing ? undefined : "motion-panel"}
            defaultSize={42}
            minSize={24}
            collapsedSize={0}
            collapsible
            onCollapse={() => setRightPanelCollapsed(true)}
            onExpand={() => setRightPanelCollapsed(false)}
          >
            {rightPanelCollapsed ? null : <SkillCreatorPanel />}
          </Panel>
          <ResizeHandle
            disabled={rightPanelCollapsed}
            tabIndex={rightPanelCollapsed ? -1 : 0}
            onDragging={setIsMiddlePanelResizing}
          />
          <Panel defaultSize={40} minSize={28}>
            <CenterPanel
              renderAttachments={renderAttachments}
              onBeforeSend={onBeforeSend}
              chatInputLabel="技能编辑对话输入框"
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
          </Panel>
        </PanelGroup>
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

function SkillCreatorHeader({
  sessionId,
  skillName,
}: {
  sessionId: string
  skillName: string
}) {
  const [showPublish, setShowPublish] = useState(false)

  return (
    <>
      <header className="border-b border-[hsl(var(--border))] px-6 py-4">
        <div className="flex items-center justify-between">
          <div className="flex flex-col gap-0.5">
            <h1 className="text-sm font-semibold">编辑 {skillName}</h1>
            <p className="text-xs text-[hsl(var(--muted-foreground))]">
              会话ID: {sessionId}
            </p>
          </div>
          <button
            type="button"
            onClick={() => setShowPublish(true)}
            className="flex items-center gap-1.5 rounded-md border border-[hsl(var(--border))] px-3 py-1.5 text-xs text-[hsl(var(--foreground))] transition-colors hover:bg-[hsl(var(--accent))]"
          >
            <Upload size={12} />
            发布
          </button>
        </div>
      </header>
      {showPublish && (
        <PublishDialog sessionId={sessionId} onClose={() => setShowPublish(false)} />
      )}
    </>
  )
}

function SkillCreatorLeftPanel({
  sessionId,
  skillName,
}: {
  sessionId: string
  skillName: string
}) {
  const [query, setQuery] = useState("")
  const [expandedResources, setExpandedResources] = useState<Set<ResourceCategoryKey>>(
    new Set(["database", "knowledge", "tools", "agent", "env"]),
  )
  const queryClient = useQueryClient()

  // Fetch skill-info to check which resources are already added
  const { data: skillInfo } = useQuery({
    queryKey: ["sessions", sessionId, "skill-info"],
    queryFn: async () => {
      const response = await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/skill-info`)
      return response as {
        resources?: SkillInfoResources
        skill_test_session_id?: string | null
      } | null
    },
  })

  const skillTestSessionId = skillInfo?.skill_test_session_id ?? null
  const activeWorkspaceTab = useSkillCreatorStore((s) => s.activeWorkspaceTab)
  const setActiveWorkspaceTab = useSkillCreatorStore((s) => s.setActiveWorkspaceTab)
  const workspaceTabSessionRef = useRef<string | null>(null)
  // 切换 skill session 时，把工作区 tab 重置为 "skill"，避免上一会话遗留的
  // "test" 选择直接套到新会话上、默认进入测试工作区。
  useEffect(() => {
    if (workspaceTabSessionRef.current === sessionId) return
    workspaceTabSessionRef.current = sessionId
    setActiveWorkspaceTab("skill")
  }, [sessionId, setActiveWorkspaceTab])
  const effectiveWorkspaceTab: "skill" | "test" =
    skillTestSessionId && activeWorkspaceTab === "test" ? "test" : "skill"
  const workspaceSessionId =
    effectiveWorkspaceTab === "test" && skillTestSessionId ? skillTestSessionId : sessionId

  // Build a set of added resource IDs for quick lookup
  const addedResourceIds = useMemo(() => {
    const ids = new Set<string>()
    if (skillInfo?.resources) {
      for (const [resourceType, list] of Object.entries(skillInfo.resources)) {
        for (const item of list) {
          if (item.id) ids.add(buildResourceAddedKey(resourceType, String(item.id)))
        }
      }
    }
    return ids
  }, [skillInfo])

  const {
    data: toolProviders = [],
    error: toolsError,
  } = useToolProviders()
  const {
    data: dataSources = [],
    error: dataSourcesError,
  } = useDataSources()
  const {
    data: agents = [],
    error: agentsError,
  } = useAgents()

  const toggleResource = (type: ResourceCategoryKey) => {
    setExpandedResources((prev) => {
      const next = new Set(prev)
      if (next.has(type)) {
        next.delete(type)
      } else {
        next.add(type)
      }
      return next
    })
  }

  const resourceCategories = useMemo<ResourceCategoryConfig[]>(() => {
    const toResourceItem = <T extends { id: string; name: string; description?: string; tags?: string[] }>(
      item: T,
    ): ResourceItem => ({
      ...item,
      id: item.id,
      name: item.name,
      description: item.description,
      tags: item.tags,
    })

    const matchQuery = query.trim().toLowerCase()
    const filterItems = (items: ResourceItem[]) =>
      matchQuery.length === 0
        ? items
        : items.filter((item) => item.name.toLowerCase().includes(matchQuery))

    const sortItems = (items: ResourceItem[]) =>
      [...items].sort((a, b) => a.name.localeCompare(b.name))

    return [
      {
        key: "tools" as const,
        icon: <Wrench size={14} />,
        label: "工具",
        colorClass: "text-[hsl(var(--swf-warning))]",
        items: filterItems(sortItems(toolProviders.map(toResourceItem))),
        apiType: "tools",
      },
      {
        key: "database" as const,
        icon: <Database size={14} />,
        label: "数据源",
        colorClass: "text-[hsl(var(--muted-foreground))]",
        items: filterItems(sortItems(dataSources.map(toResourceItem))),
        apiType: "datasource",
      },
      {
        key: "agent" as const,
        icon: <Bot size={14} />,
        label: "智能体",
        colorClass: "text-[hsl(var(--muted-foreground))]",
        items: filterItems(sortItems(agents.map(toResourceItem))),
        apiType: "agent",
      },
    ]
  }, [toolProviders, dataSources, agents, query])

  const hasError = Boolean(toolsError || dataSourcesError || agentsError)
  const hasAvailableResources =
    toolProviders.length > 0 || dataSources.length > 0 || agents.length > 0

  // 点「可用资源」里某项的加号:不再硬触发写 resource/*.json + SKILL.md「可用资源」段,
  // 而是直接把这个资源以一句话交给右侧智能体。关键设计:智能体只用 `blade resource get`
  // **验证**资源、了解结构,**不能把取到的配置值(尤其密码/密钥)写进技能文件**——而是把
  // `blade resource get <id>` 这条命令本身作为步骤写进技能流程,让运行期执行技能的智能体
  // 再动态取配置(凭据不落盘到 skill)。资源名是不可信数据(防 prompt 注入):去控制字符/尖
  // 括号 + 截断 + JSON 引号包裹;操作句柄只用不可变的 id。
  const handleSendResourceToAgent = (item: ResourceItem, category: ResourceCategoryConfig) => {
    // 智能体正在回复(streaming)时起新一轮会被后端拒(Session already has an active chat),
    // 直接提示用户等它结束再加,不做排队。
    if (useChatStore.getState().isStreaming[sessionId]) {
      toast.error("智能体正在回复中，请等它结束后再添加资源")
      return
    }
    const kind = [category.apiType, item.subtype, item.driver]
      .filter((v): v is string => typeof v === "string" && v.length > 0)
      .join("/")
    const safeName = item.name.replace(/[\r\n\t<>]+/g, " ").slice(0, 80)
    const intent = `资源 id=${item.id}，类型 ${kind}，名称：${JSON.stringify(safeName)}。用 \`blade resource get ${item.id}\` 取配置来了解、验证它，但别把取到的值（尤其密码/密钥）写进技能文件——而是把 \`blade resource get ${item.id}\` 这条命令写进技能流程、与业务结合，让运行技能的智能体到那一步自己取最新配置。先想清楚把它放在流程哪一步、怎么用，给我你的方案，等我确认。`
    getSocket().send(sessionId, intent, "executing")
  }

  const handleRemoveResource = async (item: ResourceItem, category: ResourceCategoryConfig) => {
    try {
      await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/skill-delete-resource`, {
        method: "POST",
        body: JSON.stringify({
          type: category.apiType,
          subtype: (item.subtype as string) || category.apiType,
          id: item.id,
          name: item.name,
        }),
      })
      queryClient.invalidateQueries({ queryKey: ["sessions", sessionId, "skill-info"] })
    } catch (error) {
      console.error("Failed to remove resource:", error)
      alert(error instanceof Error ? error.message : "移除资源失败")
    }
  }

  return (
    <div className="flex h-full flex-col bg-[hsl(var(--card))]">
      <SkillCreatorHeader
        sessionId={sessionId}
        skillName={skillName}
      />
      <div className="flex min-h-0 flex-1 flex-col">
        {skillTestSessionId ? (
          <div className="flex shrink-0 items-center gap-1 border-b border-[hsl(var(--border))] px-3 py-2">
            <button
              type="button"
              onClick={() => setActiveWorkspaceTab("skill")}
              className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors ${
                effectiveWorkspaceTab === "skill"
                  ? "bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))]"
                  : "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
              }`}
            >
              <Hammer size={12} />
              技能定义
            </button>
            <button
              type="button"
              onClick={() => setActiveWorkspaceTab("test")}
              className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors ${
                effectiveWorkspaceTab === "test"
                  ? "bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))]"
                  : "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
              }`}
            >
              <FlaskConical size={12} />
              SKILL 测试
            </button>
          </div>
        ) : null}
        <WorkspaceFilesPanel
          key={workspaceSessionId}
          sessionId={workspaceSessionId}
          enableEditor
          className={`min-h-0 flex-1 px-3 py-3 ${hasAvailableResources ? "border-b" : ""}`}
          treeContainerClassName="min-h-0 flex-1 overflow-y-auto"
        />

        {hasAvailableResources ? (
          <div className="min-h-0 flex-1 overflow-y-auto">
            <div className="flex items-center justify-between px-3 py-2">
              <span className="text-[10px] font-medium tracking-[0.18em] text-[hsl(var(--muted-foreground))] uppercase">
                可用资源
              </span>
              <div className="relative">
                <Search
                  className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[hsl(var(--muted-foreground))]"
                  size={14}
                />
                <input
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="搜索资源..."
                  className="h-9 w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] pl-9 pr-3 text-sm text-[hsl(var(--foreground))] placeholder:text-[hsl(var(--muted-foreground))] outline-none focus-visible:border-[hsl(var(--ring))] focus-visible:ring-1 focus-visible:ring-[hsl(var(--ring))]"
                />
              </div>
            </div>
            {hasError ? (
              <div className="px-3 pb-2 text-xs text-[hsl(var(--swf-warning))]">
                部分资源加载失败，请检查网络或后端代理配置
              </div>
            ) : null}
            <div className="px-2 pb-4">
              {resourceCategories.map((category) => (
                <ResourceCategory
                  key={category.key}
                  category={category}
                  expanded={expandedResources.has(category.key)}
                  onToggle={() => toggleResource(category.key)}
                  addedResourceIds={addedResourceIds}
                  onAddClick={(item) => handleSendResourceToAgent(item, category)}
                  onRemoveClick={(item) => handleRemoveResource(item, category)}
                />
              ))}
            </div>
          </div>
        ) : null}
      </div>
    </div>
  )
}

function ResourceCategory({
  category,
  expanded,
  onToggle,
  addedResourceIds,
  onAddClick,
  onRemoveClick,
}: {
  category: ResourceCategoryConfig
  expanded: boolean
  onToggle: () => void
  addedResourceIds: Set<string>
  onAddClick: (item: ResourceItem) => void
  onRemoveClick: (item: ResourceItem) => void
}) {
  const { icon, label, colorClass, items } = category

  const resolveDotClass = (value: string) => {
    if (value.startsWith("text-")) {
      return `bg-${value.slice(5)}`
    }
    return "bg-[hsl(var(--muted-foreground))]"
  }

  return (
    <div className="mb-1">
      <button
        type="button"
        onClick={onToggle}
        className="flex w-full items-center gap-2 px-2 py-1.5 rounded hover:bg-[hsl(var(--accent))] text-left transition-colors"
      >
        {expanded ? (
          <ChevronDown size={14} className="text-[hsl(var(--muted-foreground))]" />
        ) : (
          <ChevronRight size={14} className="text-[hsl(var(--muted-foreground))]" />
        )}
        <span className={colorClass}>{icon}</span>
        <span className="text-sm text-[hsl(var(--foreground))]">{label}</span>
        <span className="ml-auto text-xs text-[hsl(var(--muted-foreground))]">{items.length}</span>
      </button>
      {expanded && (
        <div className="ml-6 space-y-0.5">
          {items.length === 0 ? (
            <div className="px-2 py-1 text-xs text-[hsl(var(--muted-foreground))]">
              无匹配资源
            </div>
          ) : (
            items.map((item) => {
              const isAdded = addedResourceIds.has(buildResourceAddedKey(category.apiType, item.id))
              return (
                <div
                  key={item.id}
                  className={`group flex items-center gap-2 px-2 py-1 text-sm rounded transition-colors ${
                    isAdded
                      ? "text-[hsl(var(--swf-success))] bg-[hsl(var(--swf-success-soft))]"
                      : "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))]"
                  }`}
                >
                  {isAdded ? (
                    <Check size={12} className="text-[hsl(var(--swf-success))] shrink-0" />
                  ) : (
                    <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${resolveDotClass(colorClass)}`} />
                  )}
                  <span className="truncate flex-1">{item.name}</span>
                  {isAdded ? (
                    <button
                      type="button"
                      onClick={() => onRemoveClick(item)}
                      className="opacity-0 group-hover:opacity-100 p-0.5 rounded hover:bg-[hsl(var(--swf-danger-soft))] transition-opacity"
                      title="从 SKILL 移除"
                    >
                      <Minus size={14} className="text-[hsl(var(--swf-danger))]" />
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => onAddClick(item)}
                      className="opacity-0 group-hover:opacity-100 p-0.5 rounded hover:bg-[hsl(var(--muted))] transition-opacity"
                      title="交给智能体处理"
                    >
                      <Plus size={14} className="text-[hsl(var(--muted-foreground))]" />
                    </button>
                  )}
                </div>
              )
            })
          )}
        </div>
      )}
    </div>
  )
}

function PublishDialog({ sessionId, onClose }: { sessionId: string; onClose: () => void }) {
  const [org, setOrg] = useState("")
  const [publishing, setPublishing] = useState(false)
  const [result, setResult] = useState<{ success: boolean; message: string } | null>(null)

  const { data: orgsData } = useQuery({
    queryKey: ["skill-orgs"],
    queryFn: () => listSkillOrgs(),
  })
  const orgs = orgsData?.orgs ?? []
  const orgOptions = orgsData?.org_options ?? orgs.map((id) => ({
    id,
    display_name: id,
    kind: "org" as const,
    is_mine: false,
  }))

  const handlePublish = async () => {
    if (!org) return
    setPublishing(true)
    setResult(null)
    try {
      const res = await publishSkill(sessionId, org)
      setResult({ success: true, message: `发布成功: ${res.skill_id}` })
    } catch (error) {
      setResult({
        success: false,
        message: error instanceof Error ? error.message : "发布失败",
      })
    } finally {
      setPublishing(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4"
      onClick={onClose}
      onKeyDown={(e) => { if (e.key === "Escape") onClose() }}
    >
      <div
        className="w-full max-w-md rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] shadow-[var(--swf-shadow-overlay)]"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-[hsl(var(--border))] px-5 py-4">
          <h3 className="text-base font-semibold text-[hsl(var(--foreground))]">发布技能</h3>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md p-1 text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))]"
          >
            <X size={16} />
          </button>
        </div>

        <div className="px-5 py-4 space-y-4">
          <div>
            <label htmlFor="publish-org" className="block text-sm font-medium text-[hsl(var(--foreground))] mb-1.5">
              组织
            </label>
            <select
              id="publish-org"
              value={org}
              onChange={(e) => setOrg(e.target.value)}
              className="w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 text-sm text-[hsl(var(--foreground))] outline-none focus-visible:border-[hsl(var(--ring))] focus-visible:ring-1 focus-visible:ring-[hsl(var(--ring))]"
            >
              <option value="">选择组织...</option>
              {orgOptions.map((option) => (
                <option key={option.id} value={option.id}>{option.display_name}</option>
              ))}
            </select>
          </div>

          {result && (
            <div className={`rounded-md px-3 py-2 text-sm ${
              result.success
                ? "bg-[hsl(var(--swf-success-soft))] text-[hsl(var(--swf-success))]"
                : "bg-[hsl(var(--swf-danger-soft))] text-[hsl(var(--swf-danger))]"
            }`}>
              {result.message}
            </div>
          )}
        </div>

        <div className="flex justify-end gap-2 border-t border-[hsl(var(--border))] px-5 py-4">
          <button
            type="button"
            onClick={onClose}
            disabled={publishing}
            className="rounded-md border border-[hsl(var(--border))] px-3 py-1.5 text-sm text-[hsl(var(--foreground))] transition-colors hover:bg-[hsl(var(--accent))] disabled:opacity-50"
          >
            取消
          </button>
          <button
            type="button"
            onClick={handlePublish}
            disabled={publishing || !org}
            className="flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm disabled:opacity-50 bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))] transition-colors duration-[120ms] ease-out hover:bg-[hsl(var(--swf-primary-hover))]"
          >
            <Upload size={14} />
            {publishing ? "发布中..." : "确认发布"}
          </button>
        </div>
      </div>
    </div>
  )
}
