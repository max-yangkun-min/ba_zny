import {
  apiFetchText,
  getSocket,
  MarkdownContent,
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
  getProgressClassName,
  getProgressLabel,
  parseModuleTimeline,
} from "./software-factory-utils"

type TaskType = "requirements" | "ui" | "tech" | "split" | "coding"
type BoardViewMode = "classic" | "progress"
type ProgressLaneKey = "unassigned" | "not_started" | "in_progress" | "in_review" | "done"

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

const PROGRESS_COLUMNS: Array<{ key: ProgressLaneKey; title: string }> = [
  { key: "unassigned", title: "待分配" },
  { key: "not_started", title: "待开始" },
  { key: "in_progress", title: "运行中" },
  { key: "in_review", title: "审核中" },
  { key: "done", title: "完成" },
]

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
  朱里: ["#FB923C", "#F97316"],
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
  const [codingSelectedTopic, setCodingSelectedTopic] = useState<string>("")
  const [codingSelectedTasks, setCodingSelectedTasks] = useState<Set<string>>(new Set())
  const [codingPreviewPath, setCodingPreviewPath] = useState<string>("")
  const [codingPreviewTab, setCodingPreviewTab] = useState<"design" | "tasks" | "requirements">("design")
  const [chatCollapsed, setChatCollapsed] = useState(true)
  const [viewMode, setViewMode] = useState<BoardViewMode>("classic")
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
      return {
        sessionId: created.session_id,
        topicId: payload.topicId,
        assigneeType: selectedAssigneeOption?.type ?? null,
      }
    },
    onSuccess: (result) => {
      if (result.assigneeType === "agent") {
        window.open(
          `/factory/${softwareId}/topic/${result.topicId}/${result.sessionId}`,
          "_blank",
          "noopener,noreferrer",
        )
      }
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
        label: string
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
        label: item.label ?? "",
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
            return [card.sessionId, { hasShared: false, hasMessages: false, files: [] }] as const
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
            return [card.sessionId, { hasShared: files.length > 0, hasMessages, files }] as const
          } catch {
            return [card.sessionId, { hasShared: false, hasMessages: false, files: [] }] as const
          }
        }),
      )
      return Object.fromEntries(rows) as Record<string, { hasShared: boolean; hasMessages: boolean; files: { name: string; path: string }[] }>
    },
    enabled: Number.isFinite(softwareId) && Boolean(softwareQuery.data),
  })

  const hasTopicModuleSession = (topicId: string, moduleKey: string) =>
    topicModules.some(
      (item) => item.topic_key === topicId && item.module_key === moduleKey && Boolean(item.session_id),
    )

  const getCardProgress = (card: {
    session_id: string
    first_output_at: string | null
  }) => {
    if (!card.session_id) return "not_started" as const
    if (card.first_output_at) return "has_output" as const
    const p = moduleProgressQuery.data?.[card.session_id]
    if (p?.hasShared) return "has_output" as const
    if (p?.hasMessages) return "in_progress" as const
    return "not_started" as const
  }

  const progressBoard = useMemo(() => {
    const lanes: Record<
      ProgressLaneKey,
      Array<{
        kind: "pending" | "session"
        topicId: string
        topicTitle: string
        moduleKey: string
        moduleTitle: string
        sessionId?: string
        assigneeName?: string | null
        assigneeType?: "user" | "agent" | null
        progressLabel?: string
      }>
    > = {
      unassigned: [],
      not_started: [],
      in_progress: [],
      in_review: [],
      done: [],
    }

    if (topics.length === 0) return lanes

    for (const topic of topics) {
      const nextPending = (() => {
        if (!hasTopicModuleSession(topic.id, "requirements_discussion")) {
          return { moduleKey: "requirements_discussion", moduleTitle: "需求讨论" } as const
        }
        if (!hasTopicModuleSession(topic.id, "ui_design")) {
          return { moduleKey: "ui_design", moduleTitle: "UI设计" } as const
        }
        if (!hasTopicModuleSession(topic.id, "technical_design")) {
          return { moduleKey: "technical_design", moduleTitle: "技术设计" } as const
        }
        if (!hasTopicModuleSession(topic.id, "work_split")) {
          return { moduleKey: "work_split", moduleTitle: "分工" } as const
        }
        return null
      })()
      if (nextPending) {
        lanes.unassigned.push({
          kind: "pending",
          topicId: topic.id,
          topicTitle: topic.title,
          moduleKey: nextPending.moduleKey,
          moduleTitle: nextPending.moduleTitle,
        })
      }
    }

    for (const list of Object.values(cardsByType)) {
      for (const card of list) {
        const rawModule = topicModules.find(
          (item) =>
            item.topic_key === card.topicId &&
            item.module_key === card.module_key &&
            item.session_id === card.sessionId,
        )
        const timelineStatus = (() => {
          if (!rawModule?.timeline_json) return ""
          try {
            const events = JSON.parse(rawModule.timeline_json)
            if (!Array.isArray(events) || events.length === 0) return ""
            const last = events[events.length - 1]
            return String((last as { status?: unknown }).status ?? "")
          } catch {
            return ""
          }
        })()

        let lane: ProgressLaneKey = "not_started"
        const normalized = timelineStatus.toLowerCase()
        if (["completed", "done"].includes(normalized)) {
          lane = "done"
        } else if (
          ["reviewing", "in_review", "review", "artifact_submitted", "has_output"].includes(normalized)
        ) {
          lane = "in_review"
        } else {
          const progress = getCardProgress(card)
          if (progress === "in_progress") lane = "in_progress"
          if (progress === "has_output") lane = "in_review"
          if (progress === "not_started") lane = "not_started"
        }

        lanes[lane].push({
          kind: "session",
          topicId: card.topicId,
          topicTitle: card.topicTitle,
          moduleKey: card.module_key,
          moduleTitle: MODULE_SHARE_FOLDER_NAMES[card.module_key] ?? card.module_key,
          sessionId: card.sessionId,
          assigneeName: card.assigneeName,
          assigneeType: card.assigneeType,
          progressLabel: getProgressLabel(getCardProgress(card)),
        })
      }
    }
    return lanes
  }, [cardsByType, moduleProgressQuery.data, topicModules, topics])

  const codingTasksQuery = useQuery({
    queryKey: ["software-factory", "coding-tasks", softwareId],
    queryFn: () => softwareFactoryApi.listCodingTasks(softwareId),
    enabled: pendingTaskType === "coding" && Number.isFinite(softwareId),
  })

  const TAB_FILE_MAP = { design: "design.md", tasks: "tasks.md", requirements: "requirements.md" } as const
  const codingPreviewFilePath = codingPreviewPath ? `${codingPreviewPath}/${TAB_FILE_MAP[codingPreviewTab]}` : ""
  const codingPreviewQuery = useQuery({
    queryKey: ["software-factory", "share-file-content", softwareId, codingPreviewFilePath],
    queryFn: () => softwareFactoryApi.readShareFileContent(softwareId, codingPreviewFilePath),
    enabled: Boolean(codingPreviewFilePath) && Number.isFinite(softwareId),
  })

  const startCodingMutation = useMutation({
    mutationFn: async (payload: { topicName: string; taskPaths: string[] }) => {
      return softwareFactoryApi.startCoding(softwareId, {
        topic_name: payload.topicName,
        task_paths: payload.taskPaths,
        assignee_name: selectedAssigneeOption?.name,
        assignee_type: selectedAssigneeOption?.type,
      })
    },
    onSuccess: () => {
      void softwareQuery.refetch()
    },
  })

  const openPendingDialog = (taskType: TaskType) => {
    setPendingTaskType(taskType)
    if (taskType === "coding") {
      setCodingSelectedTopic("")
      setCodingSelectedTasks(new Set())
      setCodingPreviewPath("")
      setCodingPreviewTab("design")
    }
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
    if (pendingTaskType === "split") {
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
      const technicalBound = topicModules.some(
        (item) =>
          item.topic_key === selectedTopicId &&
          item.module_key === "technical_design" &&
          Boolean(item.session_id),
      )
      if (!technicalBound) {
        window.alert("请先开启该主题的技术设计")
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

  const rightColumnCount = viewMode === "classic" ? TASK_COLUMNS.length + 1 : PROGRESS_COLUMNS.length + 1

  return (
    <div className="min-h-screen w-full bg-[hsl(var(--background))] px-4 py-4 text-[hsl(var(--foreground))]">
      <div className="mb-3 flex items-center gap-3 rounded-md border bg-[hsl(var(--card))] px-3 py-2">
        <Link href="/factory" className="text-sm text-[hsl(var(--muted-foreground))] hover:underline">
          返回项目列表
        </Link>
        <span className="text-sm text-[hsl(var(--muted-foreground))]">/</span>
        <h1 className="truncate text-base font-semibold">{softwareQuery.data?.name ?? "看板"}</h1>
        <div className="ml-auto inline-flex items-center rounded-md border p-0.5 text-xs">
          <button
            type="button"
            className={`rounded px-2 py-1 ${viewMode === "classic" ? "bg-[hsl(var(--muted))] text-[hsl(var(--foreground))]" : "text-[hsl(var(--muted-foreground))]"}`}
            onClick={() => setViewMode("classic")}
          >
            典型视图
          </button>
          <button
            type="button"
            className={`rounded px-2 py-1 ${viewMode === "progress" ? "bg-[hsl(var(--muted))] text-[hsl(var(--foreground))]" : "text-[hsl(var(--muted-foreground))]"}`}
            onClick={() => setViewMode("progress")}
          >
            进度视图
          </button>
        </div>
      </div>

      <div
        ref={boardRef}
        className="grid min-h-[calc(100vh-84px)] gap-3"
        style={{
          gridTemplateColumns: chatCollapsed
            ? `repeat(${rightColumnCount}, minmax(0, 1fr))`
            : `${aiPanelWidth}px repeat(${rightColumnCount}, minmax(0, 1fr))`,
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

        {viewMode === "classic" ? TASK_COLUMNS.map((column) => {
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
                          // 编码任务：首次进入时自动发送引导消息
                          if (column.type === "coding") {
                            const autoKey = `factory-coding:auto-started:${card.sessionId}`
                            if (!window.sessionStorage.getItem(autoKey)) {
                              window.sessionStorage.setItem(autoKey, "1")
                              const topicTitle = topic?.title ?? card.topicId
                              getSocket().send(
                                card.sessionId,
                                `请先阅读 docs/ 目录下的开发任务文档（包括 design.md、tasks.md、requirements.md）和开发规范.md，了解"${topicTitle}"的开发任务细节和编码规范，并理解当前工作区已有的代码框架，然后开始编码工作。`,
                              )
                            }
                          }
                          const targetUrl = `/factory/${softwareId}/topic/${card.topicId}/${card.sessionId}`
                          window.open(targetUrl, "_blank", "noopener,noreferrer")
                        }}
                      >
                        <div className="flex items-center justify-between gap-1">
                          <p className="font-medium">{topic?.title ?? card.topicId}</p>
                          {(() => {
                            const progress = getCardProgress(card)
                            return (
                              <span className={["inline-flex shrink-0 items-center rounded-full px-1.5 py-0.5 text-[10px] font-medium", getProgressClassName(progress)].join(" ")}>
                                {getProgressLabel(progress)}
                              </span>
                            )
                          })()}
                        </div>
                        {card.label ? (
                          <p className="mt-0.5 truncate text-[10px] text-[hsl(var(--muted-foreground))]">{card.label}</p>
                        ) : null}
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
        }) : PROGRESS_COLUMNS.map((column) => {
          const list = progressBoard[column.key]
          return (
            <section key={column.key} className="h-full min-w-0 rounded-md border bg-[hsl(var(--card))] p-3">
              <p className="text-sm font-medium">{column.title}</p>
              <div className="mt-2 space-y-2">
                {list.map((item, index) => {
                  if (item.kind === "pending") {
                    return (
                      <div
                        key={`${column.key}-pending-${item.topicId}-${item.moduleKey}-${index}`}
                        className="rounded border border-dashed px-2 py-2 text-xs"
                      >
                        <p className="font-medium">{item.topicTitle}</p>
                        <p className="mt-1 text-[11px] text-[hsl(var(--muted-foreground))]">待分配：{item.moduleTitle}</p>
                      </div>
                    )
                  }
                  return (
                    <div
                      key={`${column.key}-${item.topicId}-${item.sessionId}-${index}`}
                      className="cursor-pointer rounded border px-2 py-2 text-xs hover:bg-[hsl(var(--muted))]"
                      onClick={() => {
                        if (!item.sessionId) return
                        window.open(`/factory/${softwareId}/topic/${item.topicId}/${item.sessionId}`, "_blank", "noopener,noreferrer")
                      }}
                    >
                      <div className="flex items-center justify-between gap-1">
                        <p className="font-medium">{item.topicTitle}</p>
                        <span className="inline-flex shrink-0 items-center rounded-full bg-[hsl(var(--muted))] px-1.5 py-0.5 text-[10px] text-[hsl(var(--muted-foreground))]">
                          {item.moduleTitle}
                        </span>
                      </div>
                      <div className="mt-1.5 flex items-center gap-1">
                        {item.assigneeName ? (
                          <>
                            <AssigneeAvatar option={{ name: item.assigneeName, type: item.assigneeType ?? "agent" }} />
                            <span className="text-[11px] text-[hsl(var(--muted-foreground))]">{item.assigneeName}</span>
                          </>
                        ) : (
                          <span className="text-[11px] text-[hsl(var(--muted-foreground))]">未分配</span>
                        )}
                      </div>
                      {item.sessionId ? (
                        <div className="mt-1 flex items-center justify-between">
                          <span className="truncate text-[10px] text-[hsl(var(--muted-foreground)/0.6)]">{item.sessionId}</span>
                          <span className="shrink-0 text-[11px] text-[hsl(var(--primary))]">
                            {item.progressLabel ?? "查看"} →
                          </span>
                        </div>
                      ) : null}
                    </div>
                  )
                })}
                {list.length === 0 ? (
                  <div className="rounded border border-dashed px-2 py-2 text-xs text-[hsl(var(--muted-foreground))]">
                    暂无内容
                  </div>
                ) : null}
              </div>
            </section>
          )
        })}
      </div>

      {pendingTaskType && pendingTaskType !== "coding" ? (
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

      {pendingTaskType === "coding" ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 px-4">
          <div className="flex h-[70vh] w-full max-w-4xl flex-col rounded-lg border bg-[hsl(var(--card))]">
            {/* 标题栏 */}
            <div className="shrink-0 border-b px-5 py-3">
              <p className="text-sm font-medium">选择编码任务</p>
              <p className="mt-0.5 text-xs text-[hsl(var(--muted-foreground))]">
                从共享区的分工目录中选择任务包，点击任务包可预览文档
              </p>
            </div>

            {/* 左右分栏 */}
            <div className="flex min-h-0 flex-1">
              {/* 左栏：任务列表 */}
              <div className="flex w-64 shrink-0 flex-col border-r">
                <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
                  {codingTasksQuery.isLoading ? (
                    <p className="text-xs text-[hsl(var(--muted-foreground))]">加载任务列表...</p>
                  ) : (codingTasksQuery.data?.topics ?? []).length === 0 ? (
                    <p className="text-xs text-[hsl(var(--muted-foreground))]">当前还没有任务包，请先在分工模块中生成。</p>
                  ) : (
                    <div className="space-y-3">
                      {(codingTasksQuery.data?.topics ?? []).map((topicGroup) => (
                        <div key={topicGroup.topic_name}>
                          <p className="mb-1 text-[10px] font-medium tracking-wider text-[hsl(var(--muted-foreground))] uppercase">
                            {topicGroup.topic_name}
                          </p>
                          <div className="space-y-0.5">
                            {topicGroup.tasks.map((task) => {
                              const isSelected = codingSelectedTasks.has(task.path)
                              const isPreviewing = codingPreviewPath === task.path
                              return (
                                <div
                                  key={task.path}
                                  className={[
                                    "flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-xs transition-colors",
                                    isPreviewing ? "bg-[hsl(var(--primary)/0.12)] font-medium" : "hover:bg-[hsl(var(--muted))]",
                                    isSelected ? "ring-1 ring-[hsl(var(--primary)/0.5)]" : "",
                                  ].join(" ")}
                                  onClick={() => {
                                    setCodingPreviewPath(task.path)
                                    setCodingPreviewTab("design")
                                    // 切换 topic 时清空已选
                                    if (codingSelectedTopic && codingSelectedTopic !== topicGroup.topic_name) {
                                      setCodingSelectedTasks(new Set())
                                    }
                                    setCodingSelectedTopic(topicGroup.topic_name)
                                  }}
                                >
                                  <input
                                    type="checkbox"
                                    className="shrink-0"
                                    checked={isSelected}
                                    onChange={(e) => {
                                      e.stopPropagation()
                                      // 切换 topic 时清空已选
                                      if (codingSelectedTopic !== topicGroup.topic_name) {
                                        setCodingSelectedTopic(topicGroup.topic_name)
                                        setCodingSelectedTasks(new Set([task.path]))
                                        setCodingPreviewPath(task.path)
                                        setCodingPreviewTab("design")
                                        return
                                      }
                                      setCodingSelectedTasks((prev) => {
                                        const next = new Set(prev)
                                        if (e.target.checked) {
                                          next.add(task.path)
                                        } else {
                                          next.delete(task.path)
                                        }
                                        return next
                                      })
                                    }}
                                    onClick={(e) => e.stopPropagation()}
                                  />
                                  <span className="min-w-0 truncate">{task.name}</span>
                                </div>
                              )
                            })}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* 分配给 */}
                <div className="shrink-0 border-t px-3 py-2">
                  <p className="mb-1 text-[10px] font-medium text-[hsl(var(--muted-foreground))]">分配给</p>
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
                          onClick={() => { setSelectedAssignee(option.name); setAssigneeMenuOpen(false) }}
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
                          onClick={() => { setSelectedAssignee(option.name); setAssigneeMenuOpen(false) }}
                        >
                          <AssigneeAvatar option={option} />
                          <span>{option.name}</span>
                        </button>
                      ))}
                    </PopoverContent>
                  </Popover>
                </div>
              </div>

              {/* 右栏：文档预览 */}
              <div className="flex min-w-0 flex-1 flex-col">
                {codingPreviewPath ? (
                  <>
                    <div className="flex shrink-0 items-center gap-0 border-b">
                      {(["design", "tasks", "requirements"] as const).map((tab) => (
                        <button
                          key={tab}
                          type="button"
                          className={[
                            "px-4 py-2 text-xs transition-colors",
                            codingPreviewTab === tab
                              ? "border-b-2 border-[hsl(var(--primary))] font-medium text-[hsl(var(--foreground))]"
                              : "text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]",
                          ].join(" ")}
                          onClick={() => setCodingPreviewTab(tab)}
                        >
                          {{ design: "任务设计", tasks: "任务清单", requirements: "需求" }[tab]}
                        </button>
                      ))}
                    </div>
                    <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
                      {codingPreviewQuery.isLoading ? (
                        <p className="text-xs text-[hsl(var(--muted-foreground))]">加载中...</p>
                      ) : codingPreviewQuery.isError ? (
                        <p className="text-xs text-[hsl(var(--muted-foreground))]">文件不存在或无法读取</p>
                      ) : (
                        <MarkdownContent className="prose prose-sm dark:prose-invert max-w-none text-sm">
                          {codingPreviewQuery.data?.content ?? ""}
                        </MarkdownContent>
                      )}
                    </div>
                  </>
                ) : (
                  <div className="flex flex-1 items-center justify-center text-xs text-[hsl(var(--muted-foreground))]">
                    点击左侧任务包查看文档预览
                  </div>
                )}
              </div>
            </div>

            {/* 底部操作栏 */}
            <div className="flex shrink-0 items-center justify-between border-t px-5 py-3">
              <p className="text-xs text-[hsl(var(--muted-foreground))]">
                {codingSelectedTasks.size > 0
                  ? `已选 ${codingSelectedTasks.size} 个任务包`
                  : "请勾选要开发的任务包"}
              </p>
              <div className="flex gap-2">
                <button type="button" className="rounded border px-3 py-1 text-xs" onClick={() => setPendingTaskType(null)}>
                  取消
                </button>
                <button
                  type="button"
                  disabled={codingSelectedTasks.size === 0 || startCodingMutation.isPending}
                  className="rounded bg-[hsl(var(--primary))] px-3 py-1 text-xs text-[hsl(var(--primary-foreground))] disabled:opacity-50"
                  onClick={() => {
                    startCodingMutation.mutate({
                      topicName: codingSelectedTopic,
                      taskPaths: Array.from(codingSelectedTasks),
                    })
                    setPendingTaskType(null)
                  }}
                >
                  {startCodingMutation.isPending ? "创建中..." : "开始编码"}
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}
