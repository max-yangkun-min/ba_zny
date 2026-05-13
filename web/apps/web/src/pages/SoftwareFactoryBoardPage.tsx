import {
  apiFetchText,
  getSocket,
  sessionsApi,
  softwareFactoryApi,
  useSessionStore,
} from "@agent/core"
import { useMutation, useQuery } from "@tanstack/react-query"
import { useEffect, useMemo, useRef, useState } from "react"
import { Link, useLocation, useRoute } from "wouter"
import { CenterPanel } from "../components/layout/CenterPanel"
import { Popover, PopoverContent, PopoverTrigger } from "../components/ui/popover"
import {
  MODULE_SOLUTION_MAP,
  getModuleProgress,
  getProgressClassName,
  getProgressLabel,
  parseModuleTimeline,
} from "./software-factory-utils"

type TaskType = "requirements" | "ui" | "tech" | "split" | "coding"

type TopicItem = {
  id: string
  title: string
  description: string
}

type AssigneeOption = {
  name: string
  type: "user" | "agent"
  colors?: [string, string]
}

const TASK_COLUMNS: Array<{ type: TaskType; title: string }> = [
  { type: "requirements", title: "需求讨论" },
  { type: "ui", title: "UI设计" },
  { type: "tech", title: "技术设计" },
  { type: "split", title: "分工" },
  { type: "coding", title: "代码开发" },
]

const MODULE_SHARE_FOLDER_NAMES: Record<string, string> = {
  requirements_discussion: "需求讨论",
  ui_design: "UI设计",
  technical_design: "技术设计",
  work_split: "分工",
  coding: "代码开发",
}

const TASK_TYPE_TO_MODULE_KEY: Record<TaskType, string> = {
  requirements: "requirements_discussion",
  ui: "ui_design",
  tech: "technical_design",
  split: "work_split",
  coding: "coding",
}

function normalizeTopics(raw: unknown): TopicItem[] {
  if (!raw || typeof raw !== "object") return []
  const topics = (raw as { topics?: unknown }).topics
  if (!Array.isArray(topics)) return []
  const result: TopicItem[] = []
  for (const item of topics) {
    if (!item || typeof item !== "object") continue
    const id = String((item as { id?: unknown }).id ?? "").trim()
    const title = String((item as { title?: unknown }).title ?? "").trim()
    const description = String((item as { description?: unknown }).description ?? "").trim()
    if (!id || !title) continue
    result.push({ id, title, description })
  }
  return result
}

const ASSIGNEE_COLOR_MAP: Record<string, [string, string]> = {
  刘扬: ["#7A5A3D", "#A88A68"],
  赵学智: ["#F76B1C", "#FAD961"],
  王攀峰: ["#7F56D9", "#5B3FF5"],
  颜丙政: ["#EE4266", "#FFD3A5"],
  汪从武: ["#E63946", "#F39AC6"],
  周启新: ["#8B5CF6", "#4F46E5"],
  牛泽瀚: ["#7C5CFC", "#F9A8D4"],
  郑宇: ["#D946EF", "#F59ECA"],
  张通: ["#3B82F6", "#22C55E"],
  "朱里 🧳": ["#FB923C", "#F97316"],
  马鑫: ["#3B82F6", "#2563EB"],
  数字员工001: ["#0EA5E9", "#3B82F6"],
  HermesAgent1: ["#6366F1", "#8B5CF6"],
  "dev-robot-1": ["#14B8A6", "#0D9488"],
}

function getAssigneeInitial(name: string) {
  const compact = name.replace(/\s+/g, "")
  if (!compact) return "?"
  if (/[\u4e00-\u9fa5]/u.test(compact)) return compact.slice(0, 1)
  return compact.slice(0, 1).toUpperCase()
}

function getAssigneeColors(option: AssigneeOption): [string, string] {
  if (option.colors) return option.colors
  const fromMap = ASSIGNEE_COLOR_MAP[option.name]
  if (fromMap) return fromMap
  return option.type === "user" ? ["#60A5FA", "#22D3EE"] : ["#6366F1", "#A78BFA"]
}

function AssigneeAvatar({ option }: { option: AssigneeOption }) {
  const [start, end] = getAssigneeColors(option)
  return (
    <span
      className="inline-flex h-6 w-6 items-center justify-center rounded-full text-[10px] font-medium text-white shadow-sm"
      style={{ background: `linear-gradient(135deg, ${start} 0%, ${end} 100%)`, color: "#fff" }}
      title={option.name}
    >
      {getAssigneeInitial(option.name)}
    </span>
  )
}

export function SoftwareFactoryBoardPage() {
  const [matchedWithSession, paramsWithSession] = useRoute("/factory/:softwareId/board/:topicKey/:sessionId")
  const [matchedBoard, paramsBoard] = useRoute("/factory/:softwareId/board")
  const [matchedRoot, paramsRoot] = useRoute("/factory/:softwareId")
  const softwareId = matchedWithSession
    ? Number(paramsWithSession?.softwareId)
    : matchedBoard
      ? Number(paramsBoard?.softwareId)
      : matchedRoot
        ? Number(paramsRoot?.softwareId)
        : Number.NaN
  const routeTopicKey = matchedWithSession ? (paramsWithSession?.topicKey ?? "") : ""
  const routeSessionId = matchedWithSession ? (paramsWithSession?.sessionId ?? "") : ""
  const [, navigate] = useLocation()
  const setActiveSession = useSessionStore((s) => s.setActiveSession)

  const [pendingTaskType, setPendingTaskType] = useState<TaskType | null>(null)
  const [selectedTopicId, setSelectedTopicId] = useState<string>("")
  const [selectedAssignee, setSelectedAssignee] = useState<string>("刘扬")
  const [assigneeMenuOpen, setAssigneeMenuOpen] = useState(false)
  const [chatCollapsed, setChatCollapsed] = useState(true)
  const [aiPanelWidth, setAiPanelWidth] = useState(380)
  const boardRef = useRef<HTMLDivElement | null>(null)
  const assigneeOptions: AssigneeOption[] = [
    { name: "刘扬", type: "user" as const },
    { name: "赵学智", type: "user" as const },
    { name: "王攀峰", type: "user" as const },
    { name: "颜丙政", type: "user" as const },
    { name: "汪从武", type: "user" as const },
    { name: "周启新", type: "user" as const },
    { name: "牛泽瀚", type: "user" as const },
    { name: "郑宇", type: "user" as const },
    { name: "张通", type: "user" as const },
    { name: "朱里 🧳", type: "user" as const },
    { name: "马鑫", type: "user" as const },
    { name: "数字员工001", type: "agent" as const },
    { name: "HermesAgent1", type: "agent" as const },
    { name: "dev-robot-1", type: "agent" as const },
  ]
  const selectedAssigneeOption =
    assigneeOptions.find((item) => item.name === selectedAssignee) ?? assigneeOptions[0]

  const softwareQuery = useQuery({
    queryKey: ["software-factory", "software", softwareId],
    queryFn: () => softwareFactoryApi.getSoftware(softwareId),
    enabled: Number.isFinite(softwareId),
  })

  const issueSessionQuery = useQuery({
    queryKey: ["software-factory", "issue-session", softwareId],
    queryFn: () => softwareFactoryApi.ensureIssueSession(softwareId),
    enabled: Number.isFinite(softwareId),
  })

  useEffect(() => {
    const sid = issueSessionQuery.data?.session_id
    if (!sid) return
    setActiveSession(sid)
  }, [issueSessionQuery.data?.session_id, setActiveSession])

  const topicsQuery = useQuery({
    queryKey: ["software-factory", "topics-file", issueSessionQuery.data?.session_id ?? ""],
    queryFn: async () => {
      const dbTopics = await softwareFactoryApi.listTopics(softwareId).catch(() => [])
      const dbNormalized = dbTopics.map((item) => ({ id: item.topic_key, title: item.title, description: item.description ?? "" }))
      const sid = issueSessionQuery.data?.session_id
      if (!sid) return dbNormalized as TopicItem[]
      try {
        const raw = await apiFetchText(`/api/sessions/${sid}/files/${encodeURIComponent("topics-list.json")}`)
        const fileTopics = normalizeTopics(JSON.parse(raw))
        const filePayload = fileTopics.map((item) => ({ topic_key: item.id, title: item.title, description: item.description }))
        if (JSON.stringify(fileTopics) !== JSON.stringify(dbNormalized)) {
          await softwareFactoryApi.replaceTopics(softwareId, filePayload)
        }
        return fileTopics
      } catch {
        return dbNormalized as TopicItem[]
      }
    },
    enabled: Boolean(issueSessionQuery.data?.session_id),
    refetchInterval: 3000,
  })

  const topics = topicsQuery.data ?? []
  const issueSessionId = issueSessionQuery.data?.session_id ?? ""
  const topicModules = softwareQuery.data?.topic_modules ?? []

  const issueTurnsQuery = useQuery({
    queryKey: ["software-factory", "issue-turns-count", issueSessionId],
    queryFn: async () => {
      if (!issueSessionId) return 0
      const turns = await sessionsApi.getSessionTurns(issueSessionId)
      return turns.length
    },
    enabled: Boolean(issueSessionId),
    staleTime: 30_000,
  })

  useEffect(() => {
    if (!routeSessionId) return
    setActiveSession(routeSessionId)
  }, [routeSessionId, setActiveSession])

  useEffect(() => {
    if (!issueSessionId) return
    if (issueTurnsQuery.isLoading) return
    if ((issueTurnsQuery.data ?? 0) > 0) return
    if (topics.length === 0) {
      setChatCollapsed(false)
    }
    const autoStartKey = `factory-board:auto-started:${issueSessionId}`
    if (window.sessionStorage.getItem(autoStartKey) === "1") return
    const projectName = softwareQuery.data?.name?.trim() ?? "当前项目"
    const projectDesc = softwareQuery.data?.description?.trim()
    const kickoffPrompt = projectDesc
      ? `请基于项目”${projectName}”和业务描述”${projectDesc}”先做模块拆分，生成 topics-list.json（每个 topic 包含 id、title、description 字段）。`
      : `请基于项目”${projectName}”先做模块拆分，生成 topics-list.json（每个 topic 包含 id、title、description 字段）。`
    window.sessionStorage.setItem(autoStartKey, "1")
    getSocket().send(issueSessionId, kickoffPrompt)
  }, [
    issueSessionId,
    issueTurnsQuery.data,
    issueTurnsQuery.isLoading,
    softwareQuery.data?.description,
    softwareQuery.data?.name,
    topics.length,
  ])

  const createSessionMutation = useMutation({
    mutationFn: async (payload: { topicId: string; taskType: TaskType }) => {
      const topic = topics.find((item) => item.id === payload.topicId)
      const column = TASK_COLUMNS.find((item) => item.type === payload.taskType)
      const moduleKey = TASK_TYPE_TO_MODULE_KEY[payload.taskType]
      const intent = `${softwareQuery.data?.name ?? "项目"} / ${topic?.title ?? "主题"} / ${column?.title ?? "任务"}`
      const solutionId = MODULE_SOLUTION_MAP[moduleKey]
      const created = await sessionsApi.createSessionWithRequest({ intent, solution_id: solutionId, software_factory_id: softwareId })
      await softwareFactoryApi.bindTopicModuleSession(
        softwareId,
        payload.topicId,
        TASK_TYPE_TO_MODULE_KEY[payload.taskType],
        created.session_id,
        {
          name: selectedAssigneeOption?.name,
          type: selectedAssigneeOption?.type,
        },
      )
      return { sessionId: created.session_id, topicId: payload.topicId }
    },
    onSuccess: () => {
      void softwareQuery.refetch()
    },
  })

  const cardsByType = useMemo(() => {
    const result: Record<
      TaskType,
      Array<{
        topicId: string
        topicTitle: string
        sessionId: string
        assigneeName: string | null
        assigneeType: "user" | "agent" | null
        module_key: string
        session_id: string
        first_output_at: string | null
      }>
    > = {
      requirements: [],
      ui: [],
      tech: [],
      split: [],
      coding: [],
    }
    for (const item of topicModules) {
      if (!item.session_id) continue
      const taskType = (Object.keys(TASK_TYPE_TO_MODULE_KEY) as TaskType[]).find(
        (k) => TASK_TYPE_TO_MODULE_KEY[k] === item.module_key,
      )
      if (!taskType) continue
      const parsed = parseModuleTimeline(item.timeline_json)
      result[taskType].push({
        topicId: item.topic_key,
        topicTitle: item.topic_title,
        sessionId: item.session_id,
        assigneeName: item.assignee_name ?? null,
        assigneeType: item.assignee_type === "user" || item.assignee_type === "agent"
          ? item.assignee_type
          : null,
        module_key: item.module_key,
        session_id: item.session_id,
        first_output_at: parsed.firstOutputAt,
      })
    }
    return result
  }, [topicModules])

  const moduleProgressQuery = useQuery({
    queryKey: ["software-factory", "board-module-progress", softwareId, softwareQuery.data?.updated_at ?? ""],
    queryFn: async () => {
      const allCards = Object.values(cardsByType).flat()
      const rows = await Promise.all(
        allCards.map(async (card) => {
          if (!card.sessionId) {
            return [card.module_key, { hasShared: false, hasMessages: false, files: [] }] as const
          }
          const shareFolder = MODULE_SHARE_FOLDER_NAMES[card.module_key] ?? "未分类"
          const topicName = topics.find((t) => t.id === card.topicId)?.title ?? ""
          const sharePath = topicName ? `.share/${shareFolder}/${topicName}` : `.share/${shareFolder}`
          try {
            const entries = await sessionsApi.listDir(card.sessionId, sharePath)
            const files = entries
              .filter((item) => !item.is_dir)
              .map((item) => ({ name: item.name, path: item.path }))
            const turns = await sessionsApi.getSessionTurns(card.sessionId)
            const hasMessages = turns.some((turn) => turn.role === "user" || turn.role === "assistant")
            return [card.module_key, { hasShared: files.length > 0, hasMessages, files }] as const
          } catch {
            return [card.module_key, { hasShared: false, hasMessages: false, files: [] }] as const
          }
        }),
      )
      return Object.fromEntries(rows) as Record<string, { hasShared: boolean; hasMessages: boolean; files: { name: string; path: string }[] }>
    },
    enabled: Number.isFinite(softwareId) && Boolean(softwareQuery.data),
  })

  const openPendingDialog = (taskType: TaskType) => {
    setPendingTaskType(taskType)
    const assignedTopicIds = new Set(
      (cardsByType[taskType] ?? []).map((c) => c.topicId),
    )
    const firstAvailable = topics.find((t) => !assignedTopicIds.has(t.id))
    setSelectedTopicId(firstAvailable?.id ?? "")
    setSelectedAssignee(assigneeOptions[0]?.name ?? "")
  }

  const createCardFromDialog = () => {
    if (!pendingTaskType || !selectedTopicId || !selectedAssignee) return
    if (pendingTaskType === "ui" || pendingTaskType === "tech") {
      const requirementsBound = topicModules.some(
        (item) =>
          item.topic_key === selectedTopicId &&
          item.module_key === "requirements_discussion" &&
          Boolean(item.session_id),
      )
      if (!requirementsBound) {
        window.alert("请先开启该主题的需求讨论")
        return
      }
    }
    createSessionMutation.mutate({ topicId: selectedTopicId, taskType: pendingTaskType })
    setPendingTaskType(null)
  }

  const addManualTopic = async (title: string) => {
    const normalizedTitle = title.trim()
    const sid = issueSessionQuery.data?.session_id
    if (!normalizedTitle || !sid) return
    const nextIndex = topics.length + 1
    const next = {
      topics: [...topics, { id: `topic-${nextIndex}`, title: normalizedTitle, description: "" }],
    }
    await softwareFactoryApi.replaceTopics(
      softwareId,
      next.topics.map((item) => ({ topic_key: item.id, title: item.title, description: item.description })),
    )
    await sessionsApi.writeFile(sid, "topics-list.json", JSON.stringify(next, null, 2))
    await topicsQuery.refetch()
  }

  const removeTopic = async (topicId: string) => {
    const sid = issueSessionQuery.data?.session_id
    if (!sid) return
    const next = {
      topics: topics.filter((item) => item.id !== topicId),
    }
    await softwareFactoryApi.replaceTopics(
      softwareId,
      next.topics.map((item) => ({ topic_key: item.id, title: item.title, description: item.description })),
    )
    await sessionsApi.writeFile(sid, "topics-list.json", JSON.stringify(next, null, 2))
    if (routeTopicKey === topicId) {
      navigate(`/factory/${softwareId}/board`)
    }
    void softwareQuery.refetch()
    await topicsQuery.refetch()
  }

  const startResize = (event: React.MouseEvent<HTMLDivElement>) => {
    event.preventDefault()
    const startX = event.clientX
    const startWidth = aiPanelWidth
    const minWidth = 280

    const onMouseMove = (moveEvent: MouseEvent) => {
      const delta = moveEvent.clientX - startX
      const boardWidth = boardRef.current?.clientWidth ?? 0
      const maxWidth = boardWidth > 0 ? Math.max(420, Math.floor(boardWidth * 0.45)) : 640
      const next = Math.min(maxWidth, Math.max(minWidth, startWidth + delta))
      setAiPanelWidth(next)
    }

    const onMouseUp = () => {
      window.removeEventListener("mousemove", onMouseMove)
      window.removeEventListener("mouseup", onMouseUp)
    }

    window.addEventListener("mousemove", onMouseMove)
    window.addEventListener("mouseup", onMouseUp)
  }

  if (!Number.isFinite(softwareId)) {
    return (
      <div className="p-6 text-sm">
        <p className="text-red-500">项目参数错误</p>
        <Link href="/factory" className="mt-2 inline-block underline">返回项目列表</Link>
      </div>
    )
  }

  return (
    <div className="min-h-screen w-full bg-[hsl(var(--background))] px-4 py-4 text-[hsl(var(--foreground))]">
      <div className="mb-3 flex items-center gap-3 rounded-md border bg-[hsl(var(--card))] px-3 py-2">
        <Link href="/factory" className="text-sm text-[hsl(var(--muted-foreground))] hover:underline">
          返回项目列表
        </Link>
        <span className="text-sm text-[hsl(var(--muted-foreground))]">/</span>
        <h1 className="truncate text-base font-semibold">{softwareQuery.data?.name ?? "看板"}</h1>
      </div>

      <div
        ref={boardRef}
        className="grid min-h-[calc(100vh-84px)] gap-3"
        style={{
          gridTemplateColumns: chatCollapsed
            ? "repeat(6, minmax(0, 1fr))"
            : `${aiPanelWidth}px repeat(6, minmax(0, 1fr))`,
        }}
      >
        {!chatCollapsed ? (
          <section className="relative flex h-[calc(100vh-110px)] min-w-0 flex-col rounded-md border bg-[hsl(var(--card))] p-3">
            <div className="mb-2 flex items-center justify-between">
              <p className="text-sm font-medium">AI辅助</p>
              <button
                type="button"
                className="rounded border px-2 py-1 text-xs hover:bg-[hsl(var(--muted))]"
                onClick={() => setChatCollapsed(true)}
                title="关闭"
              >
                ×
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-hidden rounded border border-[hsl(var(--border))]">
              {issueSessionId ? (
                <CenterPanel />
              ) : (
                <div className="flex h-full items-center justify-center text-xs text-[hsl(var(--muted-foreground))]">
                  初始化 Issue Chat...
                </div>
              )}
            </div>
            <div
              className="absolute -right-2 top-0 h-full w-3 cursor-col-resize"
              onMouseDown={startResize}
              title="拖动调整宽度"
            />
          </section>
        ) : null}

        <section className="h-full min-w-0 rounded-md border bg-[hsl(var(--card))] p-3">
          <div className="flex items-center justify-between gap-2">
            <p className="text-sm font-medium">模块拆分</p>
            <button
              type="button"
              className="rounded border px-2 py-1 text-xs hover:bg-[hsl(var(--muted))]"
              onClick={() => setChatCollapsed(false)}
            >
              AI辅助
            </button>
          </div>
          <p className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">
            会话：{issueSessionQuery.data?.session_id ?? "创建中..."}
          </p>

          <div className="mt-3">
            {topics.length > 0 ? (
              <div className="flex flex-col gap-2">
                {topics.map((topic) => (
                  <div
                    key={topic.id}
                    className="group relative flex items-center rounded border border-[hsl(var(--border))] px-2 py-1.5 pr-7 text-xs"
                  >
                    <button
                      type="button"
                      className="font-medium cursor-pointer"
                      onClick={() => navigate(`/factory/${softwareId}/topic/${topic.id}`)}
                    >
                      {topic.title}
                    </button>
                    <button
                      type="button"
                      className="absolute -right-0.5 -top-0.5 inline-flex h-3.5 w-3.5 items-center justify-center rounded-full border border-red-200 bg-white text-[10px] leading-none text-red-500 opacity-0 transition-opacity group-hover:opacity-100"
                      title="删除 topic"
                      onClick={() => void removeTopic(topic.id)}
                    >
                      ×
                    </button>
                  </div>
                ))}
                <button
                  type="button"
                  className="inline-flex h-6 w-6 items-center justify-center self-end text-base text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
                  onClick={() => {
                    const title = window.prompt("请输入 topic 名称")
                    if (!title) return
                    void addManualTopic(title)
                  }}
                >
                  +
                </button>
              </div>
            ) : (
              <div className="space-y-2">
                <div className="rounded border border-dashed px-2 py-2 text-xs text-[hsl(var(--muted-foreground))]">
                  AI正在进行模块拆分，请稍等片刻
                </div>
                <button
                  type="button"
                  className="inline-flex h-6 w-6 items-center justify-center self-end text-base text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
                  onClick={() => {
                    const title = window.prompt("请输入 topic 名称")
                    if (!title) return
                    void addManualTopic(title)
                  }}
                >
                  +
                </button>
              </div>
            )}
          </div>
        </section>

        {TASK_COLUMNS.map((column) => {
          const list = cardsByType[column.type]
          return (
            <section key={column.type} className="h-full min-w-0 rounded-md border bg-[hsl(var(--card))] p-3">
              <p className="text-sm font-medium">{column.title}</p>
              <div className="mt-2 space-y-2">
                {list.map((card) => {
                    const topic = topics.find((item) => item.id === card.topicId)
                    return (
                      <div
                        key={`${column.type}-${card.topicId}-${card.sessionId}`}
                        className="cursor-pointer rounded border px-2 py-2 text-xs hover:bg-[hsl(var(--muted))]"
                        onClick={() => {
                          setActiveSession(card.sessionId)
                          navigate(`/factory/${softwareId}/topic/${card.topicId}/${card.sessionId}`)
                        }}
                      >
                        <div className="flex items-center justify-between gap-1">
                          <p className="font-medium">{topic?.title ?? card.topicId}</p>
                          {(() => {
                            const progress = getModuleProgress(card, moduleProgressQuery.data)
                            return (
                              <span className={["inline-flex shrink-0 items-center rounded-full px-1.5 py-0.5 text-[10px] font-medium", getProgressClassName(progress)].join(" ")}>
                                {getProgressLabel(progress)}
                              </span>
                            )
                          })()}
                        </div>
                        <div className="mt-1.5 flex items-center gap-1">
                          {card.assigneeName ? (
                            <>
                              <AssigneeAvatar option={{ name: card.assigneeName, type: card.assigneeType ?? "agent" }} />
                              <span className="text-[11px] text-[hsl(var(--muted-foreground))]">{card.assigneeName}</span>
                            </>
                          ) : (
                            <span className="text-[11px] text-[hsl(var(--muted-foreground))]">未分配</span>
                          )}
                        </div>
                        <div className="mt-1 flex items-center justify-between">
                          <span className="truncate text-[10px] text-[hsl(var(--muted-foreground)/0.6)]">{card.sessionId}</span>
                          <span className="shrink-0 text-[11px] text-[hsl(var(--primary))]">开始工作 →</span>
                        </div>
                      </div>
                    )
                  })}
                  <button
                    type="button"
                    className="flex w-full items-center justify-center gap-1 rounded border border-dashed px-2 py-1.5 text-xs text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))]"
                    onClick={() => openPendingDialog(column.type)}
                  >
                    <span>+</span>
                    <span>添加</span>
                  </button>
              </div>
            </section>
          )
        })}
      </div>

      {pendingTaskType ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 px-4">
          <div className="w-full max-w-md rounded-lg border bg-[hsl(var(--card))] p-4">
            <p className="text-sm font-medium">选择关联 issue</p>
            <p className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">
              任务列：{TASK_COLUMNS.find((item) => item.type === pendingTaskType)?.title}
            </p>
            <div className="mt-3 space-y-2">
              {(() => {
                const assignedTopicIds = new Set(
                  (cardsByType[pendingTaskType] ?? []).map((c) => c.topicId),
                )
                return topics.length > 0 ? (
                  topics.map((topic) => {
                    const assigned = assignedTopicIds.has(topic.id)
                    return (
                      <label
                        key={topic.id}
                        className={`flex items-center gap-2 rounded border px-2 py-2 text-xs ${assigned ? "pointer-events-none opacity-40" : ""}`}
                      >
                        <input
                          type="radio"
                          name="topic"
                          disabled={assigned}
                          checked={selectedTopicId === topic.id}
                          onChange={() => setSelectedTopicId(topic.id)}
                        />
                        <span>{topic.title}</span>
                        {assigned ? <span className="ml-auto text-[10px] text-[hsl(var(--muted-foreground))]">已分配</span> : null}
                      </label>
                    )
                  })
                ) : (
                  <p className="text-xs text-[hsl(var(--muted-foreground))]">暂无 issue/topic，请先在左侧生成或手动新增。</p>
                )
              })()}
            </div>
            <div className="mt-3 space-y-2 rounded border px-2 py-2">
              <p className="text-xs font-medium">分配给</p>
              <Popover open={assigneeMenuOpen} onOpenChange={setAssigneeMenuOpen}>
                <PopoverTrigger asChild>
                  <button
                    type="button"
                    className="flex w-full items-center justify-between rounded border bg-transparent px-2 py-1 text-xs"
                  >
                    <span className="flex items-center gap-2">
                      <AssigneeAvatar option={selectedAssigneeOption} />
                      <span>{selectedAssigneeOption.name}</span>
                    </span>
                    <span className="text-[10px] text-[hsl(var(--muted-foreground))]">▼</span>
                  </button>
                </PopoverTrigger>
                <PopoverContent align="start" className="w-64 p-1">
                  <div className="px-2 py-1 text-[10px] text-[hsl(var(--muted-foreground))]">成员</div>
                  {assigneeOptions.filter((o) => o.type === "user").map((option) => (
                    <button
                      key={option.name}
                      type="button"
                      className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs hover:bg-[hsl(var(--muted))]"
                      onClick={() => {
                        setSelectedAssignee(option.name)
                        setAssigneeMenuOpen(false)
                      }}
                    >
                      <AssigneeAvatar option={option} />
                      <span>{option.name}</span>
                    </button>
                  ))}
                  <div className="mt-1 px-2 py-1 text-[10px] text-[hsl(var(--muted-foreground))]">智能体</div>
                  {assigneeOptions.filter((o) => o.type === "agent").map((option) => (
                    <button
                      key={option.name}
                      type="button"
                      className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs hover:bg-[hsl(var(--muted))]"
                      onClick={() => {
                        setSelectedAssignee(option.name)
                        setAssigneeMenuOpen(false)
                      }}
                    >
                      <AssigneeAvatar option={option} />
                      <span>{option.name}</span>
                    </button>
                  ))}
                </PopoverContent>
              </Popover>
            </div>
            <div className="mt-4 flex justify-end gap-2">
              <button type="button" className="rounded border px-3 py-1 text-xs" onClick={() => setPendingTaskType(null)}>
                取消
              </button>
              <button
                type="button"
                disabled={!selectedTopicId}
                className="rounded bg-[hsl(var(--primary))] px-3 py-1 text-xs text-[hsl(var(--primary-foreground))] disabled:opacity-50"
                onClick={createCardFromDialog}
              >
                确认
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}
