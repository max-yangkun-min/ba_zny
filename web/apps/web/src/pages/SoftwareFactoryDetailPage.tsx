import {
  apiFetchText,
  getAuthedUrl,
  getSocket,
  sessionsApi,
  useSessionStore,
  useUiStore,
  softwareFactoryApi,
} from "@agent/core"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { ChevronsDownUp, ChevronsUpDown } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import {
  type ImperativePanelHandle,
  Panel,
  PanelGroup,
  PanelResizeHandle,
} from "react-resizable-panels"
import { Link, useLocation, useRoute } from "wouter"
import { CenterPanel } from "../components/layout/CenterPanel"
import { LeftPanel } from "../components/layout/LeftPanel"
import { RightPanel } from "../components/layout/RightPanel"
import {
  MODULE_SOLUTION_MAP,
  getModuleProgress,
  getProgressBarClassName,
  getProgressClassName,
  getProgressLabel,
  parseModuleTimeline,
} from "./software-factory-utils"

type ModuleItem = {
  module_key: string
  module_name: string
  enabled: boolean
  required: boolean
  session_id: string | null
  started_at: string | null
  first_output_at: string | null
  topic_key?: string
  topic_title?: string
  topic_description?: string
  timeline_json?: string
}

type TopicGroup = {
  topic_key: string
  topic_title: string
}

function EmbeddedChatShell({ onShareFile, onSyncShare }: { onShareFile?: (path: string, name: string) => Promise<void>; onSyncShare?: () => Promise<void> }) {
  const leftCollapsed = useUiStore((s) => s.leftPanelCollapsed)
  const leftPanelSize = useUiStore((s) => s.leftPanelSize)
  const rightCollapsed = useUiStore((s) => s.rightPanelCollapsed)
  const setLeftPanelCollapsed = useUiStore((s) => s.setLeftPanelCollapsed)
  const setLeftPanelSize = useUiStore((s) => s.setLeftPanelSize)
  const leftPanelRef = useRef<ImperativePanelHandle>(null)

  useEffect(() => {
    const panel = leftPanelRef.current
    if (!panel) return

    if (leftCollapsed) {
      if (!panel.isCollapsed()) {
        panel.collapse()
      }
      return
    }

    if (panel.isCollapsed()) {
      panel.expand(leftPanelSize)
    }
  }, [leftCollapsed, leftPanelSize])

  return (
    <div className="h-full">
      <PanelGroup direction="horizontal" className="h-full">
        <Panel
          ref={leftPanelRef}
          defaultSize={leftPanelSize}
          minSize={12}
          collapsedSize={0}
          collapsible
          onCollapse={() => setLeftPanelCollapsed(true)}
          onExpand={() => setLeftPanelCollapsed(false)}
          onResize={(size) => {
            if (size > 0) {
              setLeftPanelSize(size)
            }
          }}
        >
          <LeftPanel showSessionHeader={false} onShareFile={onShareFile} onSyncShare={onSyncShare} />
        </Panel>
        <PanelResizeHandle className="w-px bg-[hsl(var(--border))] transition-colors duration-150 hover:bg-[hsl(var(--ring)/0.6)]" />
        <Panel defaultSize={55} minSize={28}>
          <CenterPanel />
        </Panel>
        {!rightCollapsed && (
          <>
            <PanelResizeHandle className="w-px bg-[hsl(var(--border))] transition-colors duration-150 hover:bg-[hsl(var(--ring)/0.6)]" />
            <Panel defaultSize={25} minSize={24} collapsible>
              <RightPanel />
            </Panel>
          </>
        )}
      </PanelGroup>
    </div>
  )
}

function displayModuleName(name: string) {
  return name.replace(/模块$/u, "")
}

const MODULE_DEPENDENCIES: Record<string, string[]> = {
  requirements_discussion: [],
  ui_design: ["requirements_discussion"],
  technical_design: ["requirements_discussion"],
  work_split: ["requirements_discussion"],
  coding: ["ui_design", "technical_design", "work_split"],
}

const MODULE_SHARE_FOLDER_NAMES: Record<string, string> = {
  requirements_discussion: "需求讨论",
  ui_design: "UI设计",
  technical_design: "技术设计",
  work_split: "分工",
  coding: "代码开发",
}

function formatTimePoint(value: string | null | undefined): string {
  if (!value) return "-"
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString("zh-CN", { hour12: false })
}

type TimelineUnit = "minute" | "hour" | "day" | "month"
type TimelineSlot = { index: number; startMs: number; endMs: number; label: string; fullLabel: string }

function toMs(value: string | null | undefined): number | null {
  if (!value) return null
  const ms = new Date(value).getTime()
  return Number.isNaN(ms) ? null : ms
}

function computeTimeline(
  startedAtValues: Array<string | null>,
  nowMs: number,
): { unit: TimelineUnit; slots: TimelineSlot[] } {
  const starts = startedAtValues.map((v) => toMs(v)).filter((v): v is number => v !== null)
  const startMs = starts.length > 0 ? Math.min(...starts) : nowMs
  const rangeMs = Math.max(1, nowMs - startMs)
  const oneMinute = 60_000
  const oneHour = 3600_000
  const oneDay = 24 * oneHour
  const unit: TimelineUnit =
    rangeMs < oneHour ? "minute" : rangeMs < oneDay ? "hour" : rangeMs < 30 * oneDay ? "day" : "month"
  const maxCols = unit === "minute" ? 60 : unit === "hour" ? 24 : unit === "day" ? 31 : 12
  const baseMs = unit === "minute" ? oneMinute : unit === "hour" ? oneHour : unit === "day" ? oneDay : 30 * oneDay
  const count = Math.min(Math.max(Math.ceil(rangeMs / baseMs), 1), maxCols)
  const stepMs = rangeMs / count
  const slots: TimelineSlot[] = Array.from({ length: count }).map((_, index) => {
    const s = startMs + stepMs * index
    const e = index === count - 1 ? nowMs + 1 : startMs + stepMs * (index + 1)
    const d = new Date(s)
    const fullLabel = d.toLocaleString("zh-CN", { hour12: false })
    const label =
      unit === "minute"
        ? `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`
        : unit === "hour"
        ? `${String(d.getHours()).padStart(2, "0")}:00`
        : unit === "day"
          ? `${d.getMonth() + 1}/${d.getDate()}`
          : `${d.getFullYear()}/${d.getMonth() + 1}`
    return { index, startMs: s, endMs: e, label, fullLabel }
  })
  return { unit, slots }
}

type OutputFile = { name: string; path: string }
type OutputTreeNode = {
  name: string
  path: string
  isDir: boolean
  children: Map<string, OutputTreeNode>
}

function createTreeNode(name: string, path: string, isDir: boolean): OutputTreeNode {
  return { name, path, isDir, children: new Map() }
}

function buildOutputTree(files: OutputFile[]): OutputTreeNode[] {
  const root = createTreeNode("", "", true)
  for (const file of files) {
    const cleanPath = file.path.replace(/^\.share\//u, "")
    const parts = cleanPath.split("/").filter(Boolean)
    let current = root
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i]
      const isLeaf = i === parts.length - 1
      const nextPath = current.path ? `${current.path}/${part}` : part
      const existing = current.children.get(part)
      if (existing) {
        current = existing
        continue
      }
      const node = createTreeNode(part, nextPath, !isLeaf)
      current.children.set(part, node)
      current = node
    }
  }
  return Array.from(root.children.values())
}

function ModuleCard({
  module,
  onClick,
  progress,
}: {
  module: ModuleItem
  onClick: (module: ModuleItem) => void
  progress: "not_started" | "in_progress" | "has_output"
}) {
  return (
    <button
      type="button"
      className="w-full rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-4 py-3 text-left text-sm shadow-sm hover:bg-[hsl(var(--muted))]"
      onClick={() => onClick(module)}
    >
      <div className="flex items-center justify-between gap-2">
        <p className="font-medium">{displayModuleName(module.module_name)}</p>
        <span
          className={[
            "inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-[10px] font-medium",
            getProgressClassName(progress),
          ].join(" ")}
        >
          {getProgressLabel(progress)}
        </span>
      </div>
      <p className="mt-1 text-xs opacity-80">
        {module.session_id ?? "暂未分配会话"}
      </p>
    </button>
  )
}

function OutputTreeView({
  node,
  moduleSessionId,
  onOpenFile,
  depth = 0,
}: {
  node: OutputTreeNode
  moduleSessionId: string | null
  onOpenFile: (filePath: string, fileName: string) => void
  depth?: number
}) {
  if (node.isDir) {
    return (
      <div style={{ paddingLeft: depth === 0 ? 0 : depth * 10 }}>
        <div className="text-xs text-[hsl(var(--muted-foreground))]">{node.name}/</div>
        <div className="space-y-1">
          {Array.from(node.children.values()).map((child) => (
            <OutputTreeView
              key={child.path}
              node={child}
              moduleSessionId={moduleSessionId}
              onOpenFile={onOpenFile}
              depth={depth + 1}
            />
          ))}
        </div>
      </div>
    )
  }
  const fullPath = `.share/${node.path}`
  return (
    <div style={{ paddingLeft: depth * 10 }}>
      <button
        type="button"
        className="text-xs text-[hsl(var(--muted-foreground))] hover:underline"
        onClick={() => {
          if (!moduleSessionId) return
          onOpenFile(fullPath, node.name)
        }}
      >
        {node.name}
      </button>
    </div>
  )
}

export function SoftwareFactoryDetailPage() {
  const [matchedWithSession, paramsWithSession] = useRoute("/factory/:softwareId/topic/:topicKey/:sessionId")
  const [matchedTopic, paramsTopic] = useRoute("/factory/:softwareId/topic/:topicKey")
  const softwareId = matchedWithSession
    ? Number(paramsWithSession?.softwareId)
    : matchedTopic
      ? Number(paramsTopic?.softwareId)
      : Number.NaN
  const routeTopicKey = matchedWithSession
    ? (paramsWithSession?.topicKey ?? "")
    : matchedTopic
      ? (paramsTopic?.topicKey ?? "")
      : ""
  const routeSessionId = matchedWithSession ? (paramsWithSession?.sessionId ?? "") : ""
  const [activeCardKey, setActiveCardKey] = useState<string>("overview")
  const [moduleBarCollapsed, setModuleBarCollapsed] = useState(false)
  const [activeTopicKey, setActiveTopicKey] = useState<string>(routeTopicKey)
  const [previewOpen, setPreviewOpen] = useState(false)
  const [previewTitle, setPreviewTitle] = useState("")
  const [previewSessionId, setPreviewSessionId] = useState<string | null>(null)
  const [previewFilePath, setPreviewFilePath] = useState<string | null>(null)
  const queryClient = useQueryClient()
  const setActiveSession = useSessionStore((state) => state.setActiveSession)
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  const registerCreatedSession = useSessionStore((state) => state.registerCreatedSession)
  const knownSessions = useSessionStore((state) => state.sessions)
  const [, navigate] = useLocation()

  const softwareQuery = useQuery({
    queryKey: ["software-factory", "software", softwareId],
    queryFn: () => softwareFactoryApi.getSoftware(softwareId),
    enabled: Number.isFinite(softwareId),
  })

  const topicGroups = useMemo<TopicGroup[]>(() => {
    const rows = softwareQuery.data?.topic_modules ?? []
    const seen = new Set<string>()
    const groups: TopicGroup[] = []
    for (const row of rows) {
      if (seen.has(row.topic_key)) continue
      seen.add(row.topic_key)
      groups.push({ topic_key: row.topic_key, topic_title: row.topic_title })
    }
    return groups
  }, [softwareQuery.data?.topic_modules])

  useEffect(() => {
    if (!routeTopicKey) return
    setActiveTopicKey(routeTopicKey)
  }, [routeTopicKey])

  useEffect(() => {
    if (!topicGroups.length) return
    if (!activeTopicKey || !topicGroups.some((item) => item.topic_key === activeTopicKey)) {
      setActiveTopicKey(topicGroups[0].topic_key)
    }
  }, [activeTopicKey, topicGroups])

  const modules = useMemo<ModuleItem[]>(() => {
    const fromTopic = softwareQuery.data?.topic_modules ?? []
    const effectiveTopicKey = activeTopicKey || routeTopicKey
    if (fromTopic.length > 0 && effectiveTopicKey) {
      return fromTopic
        .filter((item) => item.topic_key === effectiveTopicKey)
        .map((item) => {
          const parsed = parseModuleTimeline(item.timeline_json)
          return {
            module_key: item.module_key,
            module_name: item.module_name,
            enabled: item.enabled,
            required: item.required,
            order_index: item.order_index,
            session_id: item.session_id,
            started_at: parsed.startedAt,
            first_output_at: parsed.firstOutputAt,
            topic_key: item.topic_key,
            topic_title: item.topic_title,
            topic_description: item.topic_description,
            timeline_json: item.timeline_json,
          } as ModuleItem & { order_index: number }
        })
        .sort((a, b) => (a.order_index ?? 0) - (b.order_index ?? 0))
    }
    return softwareQuery.data?.modules ?? []
  }, [activeTopicKey, routeTopicKey, softwareQuery.data?.modules, softwareQuery.data?.topic_modules])

  useEffect(() => {
    if (!routeTopicKey || !routeSessionId) return
    const source = softwareQuery.data?.topic_modules ?? []
    if (source.length === 0) return
    const matched = source.find(
      (item) => item.topic_key === routeTopicKey && item.session_id === routeSessionId,
    )
    if (!matched) return
    if (activeTopicKey !== routeTopicKey) {
      setActiveTopicKey(routeTopicKey)
    }
    if (activeCardKey !== matched.module_key) {
      setActiveCardKey(matched.module_key)
    }
  }, [
    activeCardKey,
    activeTopicKey,
    routeSessionId,
    routeTopicKey,
    softwareQuery.data?.topic_modules,
  ])

  useEffect(() => {
    if (!routeSessionId || !modules.length) return
    const matchedModule = modules.find((item) => item.session_id === routeSessionId)
    if (!matchedModule) return
    setActiveCardKey(matchedModule.module_key)
  }, [modules, routeSessionId])

  const openModuleMutation = useMutation({
    mutationFn: async (module: ModuleItem) => {
      const software = softwareQuery.data
      if (!software) throw new Error("项目信息未加载")
      if (module.session_id) {
        return module.session_id
      }
      const intent = `${software.name} - ${displayModuleName(module.module_name)}`
      const created = await sessionsApi.createSessionWithRequest({ intent })
      if (module.topic_key) {
        await softwareFactoryApi.bindTopicModuleSession(
          software.id,
          module.topic_key,
          module.module_key,
          created.session_id,
        )
      } else {
        await softwareFactoryApi.bindModuleSession(software.id, module.module_key, created.session_id)
      }
      return created.session_id
    },
    onSuccess: (sessionId, module) => {
      void queryClient.invalidateQueries({ queryKey: ["software-factory", "software", softwareId] })
      setActiveCardKey(module.module_key)
      if (activeTopicKey) {
        navigate(`/factory/${softwareId}/topic/${activeTopicKey}/${sessionId}`)
      }
      void queryClient.setQueryData(
        ["software-factory", "software", softwareId],
        (previous: Awaited<ReturnType<typeof softwareFactoryApi.getSoftware>> | undefined) => {
          if (!previous) return previous
          return {
            ...previous,
            modules: previous.modules.map((item) =>
              item.module_key === module.module_key
                ? { ...item, session_id: sessionId }
                : item,
            ),
            topic_modules: previous.topic_modules.map((item) =>
              item.module_key === module.module_key && item.topic_key === module.topic_key
                ? { ...item, session_id: sessionId }
                : item,
            ),
          }
        },
      )
    },
    onError: (error) => {
      alert(error instanceof Error ? error.message : "打开会话失败")
    },
  })

  const requirementsModule = useMemo(
    () => modules.find((item) => item.module_key === "requirements_discussion") ?? null,
    [modules],
  )

  const selectedModule = useMemo(
    () => modules.find((item) => item.module_key === activeCardKey) ?? null,
    [activeCardKey, modules],
  )
  const moduleProgressQuery = useQuery({
    queryKey: ["software-factory", "module-progress", softwareId, softwareQuery.data?.updated_at ?? ""],
    queryFn: async () => {
      const moduleList = modules
      const rows = await Promise.all(
        moduleList.map(async (module) => {
          if (!module.session_id) {
            return [module.module_key, { hasShared: false, hasMessages: false, files: [] as OutputFile[] }] as const
          }
          const shareFolder = MODULE_SHARE_FOLDER_NAMES[module.module_key] ?? "未分类"
          const topicName = module.topic_title ?? ""
          const sharePath = topicName ? `.share/${shareFolder}/${topicName}` : `.share/${shareFolder}`
          try {
            const entries = await sessionsApi.listDir(module.session_id, sharePath)
            const files = entries
              .filter((item) => !item.is_dir)
              .map((item) => ({ name: item.name, path: item.path }))
            const turns = await sessionsApi.getSessionTurns(module.session_id)
            const hasMessages = turns.some((turn) => turn.role === "user" || turn.role === "assistant")
            return [module.module_key, { hasShared: files.length > 0, hasMessages, files }] as const
          } catch {
            return [module.module_key, { hasShared: false, hasMessages: false, files: [] as OutputFile[] }] as const
          }
        }),
      )
      return Object.fromEntries(rows) as Record<string, { hasShared: boolean; hasMessages: boolean; files: OutputFile[] }>
    },
    enabled: Number.isFinite(softwareId) && Boolean(softwareQuery.data) && activeCardKey === "overview",
  })
  const previewContentQuery = useQuery({
    queryKey: ["software-factory", "preview-file", previewSessionId, previewFilePath],
    queryFn: async () => {
      if (!previewSessionId || !previewFilePath) return ""
      return apiFetchText(`/api/sessions/${previewSessionId}/files/${encodeURIComponent(previewFilePath)}`)
    },
    enabled:
      previewOpen &&
      Boolean(previewSessionId) &&
      Boolean(previewFilePath) &&
      !/\.(png|jpe?g|gif|webp|bmp|svg)$/iu.test(previewFilePath ?? ""),
  })
  useEffect(() => {
    if (!selectedModule?.session_id) return
    const targetSessionId = selectedModule.session_id
    if (activeSessionId === targetSessionId) return
    let cancelled = false

    const activate = async () => {
      const known = knownSessions.find((item) => item.id === targetSessionId)
      if (!known) {
        try {
          const detail = await sessionsApi.getSession(targetSessionId)
          if (cancelled) return
          registerCreatedSession(detail)
        } catch {
          return
        }
      }
      if (!cancelled) {
        setActiveSession(targetSessionId)
      }
    }

    void activate()
    return () => {
      cancelled = true
    }
  }, [activeSessionId, knownSessions, registerCreatedSession, selectedModule?.session_id, setActiveSession])

  // 自动开启对话：进入带 sessionId 的页面时，如果没有消息则自动发送第一条
  const autoStartTurnsQuery = useQuery({
    queryKey: ["software-factory", "auto-start-turns", selectedModule?.session_id ?? ""],
    queryFn: async () => {
      if (!selectedModule?.session_id) return []
      return sessionsApi.getSessionTurns(selectedModule.session_id)
    },
    enabled: Boolean(selectedModule?.session_id) && activeCardKey !== "overview",
    staleTime: 30_000,
  })

  useEffect(() => {
    if (!selectedModule?.session_id) return
    if (activeCardKey === "overview") return
    if (!autoStartTurnsQuery.data) return
    if (autoStartTurnsQuery.data.length > 0) return
    const solutionId = MODULE_SOLUTION_MAP[selectedModule.module_key]
    if (!solutionId) return
    const autoStartKey = `factory-detail:auto-started:${selectedModule.session_id}`
    if (window.sessionStorage.getItem(autoStartKey) === "1") return
    window.sessionStorage.setItem(autoStartKey, "1")

    const topicTitle = selectedModule.topic_title ?? ""
    const topicDesc = selectedModule.topic_description ?? ""
    const projectName = softwareQuery.data?.name ?? ""
    const projectDesc = softwareQuery.data?.description ?? ""
    const moduleName = displayModuleName(selectedModule.module_name)
    const parts = [`项目「${projectName}」`]
    if (projectDesc) parts.push(`项目描述：${projectDesc}`)
    if (topicTitle) parts.push(`当前模块：${topicTitle}`)
    if (topicDesc) parts.push(`模块说明：${topicDesc}`)
    parts.push(`请开始${moduleName}工作。`)
    getSocket().send(selectedModule.session_id, parts.join("\n"))
  }, [
    activeCardKey,
    autoStartTurnsQuery.data,
    selectedModule?.module_key,
    selectedModule?.module_name,
    selectedModule?.session_id,
    selectedModule?.topic_description,
    selectedModule?.topic_title,
    softwareQuery.data?.description,
    softwareQuery.data?.name,
  ])

  const handleOpenModule = (module: ModuleItem) => {
    if (openModuleMutation.isPending) return
    const isRequirements = module.module_key === "requirements_discussion"
    if (!isRequirements && !requirementsModule?.session_id) {
      alert("请先进行需求讨论")
      return
    }
    if (module.session_id) {
      setActiveCardKey(module.module_key)
      if (activeTopicKey) {
        navigate(`/factory/${softwareId}/topic/${activeTopicKey}/${module.session_id}`)
      }
      return
    }
    openModuleMutation.mutate(module)
  }

  if (!Number.isFinite(softwareId)) {
    return (
      <div className="min-h-screen bg-[hsl(var(--background))] px-6 py-8 text-[hsl(var(--foreground))]">
        <p className="text-sm text-red-500">项目参数错误</p>
        <Link href="/factory" className="mt-3 inline-block text-sm underline">
          返回项目列表
        </Link>
      </div>
    )
  }

  return (
    <div className="min-h-screen w-full bg-[hsl(var(--background))] px-5 py-4 text-[hsl(var(--foreground))]">
      {softwareQuery.isLoading ? <p className="text-sm text-[hsl(var(--muted-foreground))]">加载中...</p> : null}
      {softwareQuery.isError ? <p className="text-sm text-red-500">项目加载失败，可能已被删除。</p> : null}

      {softwareQuery.data ? (
        <>
          <div className="flex w-full items-center gap-3 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-4 py-2">
            <Link href="/factory" className="shrink-0 text-sm text-[hsl(var(--muted-foreground))] hover:underline">
              返回项目列表
            </Link>
            <Link
              href={`/factory/${softwareId}`}
              className="shrink-0 text-sm text-[hsl(var(--muted-foreground))] hover:underline"
            >
              进入看板
            </Link>
            <span className="text-sm text-[hsl(var(--muted-foreground))]">/</span>
            <h1 className="truncate text-base font-semibold">{softwareQuery.data.name}</h1>
            {topicGroups.length > 0 ? (
              <select
                value={activeTopicKey}
                onChange={(event) => {
                  const topicKey = event.target.value
                  setActiveCardKey("overview")
                  navigate(`/factory/${softwareId}/topic/${topicKey}`)
                }}
                className="ml-auto max-w-56 rounded border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-2 py-1 text-xs"
              >
                {topicGroups.map((topic) => (
                  <option key={topic.topic_key} value={topic.topic_key}>
                    {topic.topic_title}
                  </option>
                ))}
              </select>
            ) : null}
            {softwareQuery.data.description ? (
              <p className="truncate text-sm text-[hsl(var(--muted-foreground))]">{softwareQuery.data.description}</p>
            ) : null}
          </div>

          <div className="mt-3 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-2">
            {moduleBarCollapsed ? (
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  className={[
                    "w-20 rounded-md border px-2 py-1 text-center text-xs",
                    activeCardKey === "overview"
                      ? "border-[hsl(var(--ring))] bg-[hsl(var(--muted))]"
                      : "border-[hsl(var(--border))]",
                  ].join(" ")}
                  onClick={() => {
                    setActiveCardKey("overview")
                    if (activeTopicKey) navigate(`/factory/${softwareId}/topic/${activeTopicKey}`)
                  }}
                >
                  总览
                </button>
                {modules.filter((module) => module.session_id).map((module) => (
                  <button
                    key={`mini-${module.module_key}`}
                    type="button"
                    className={[
                      "w-20 rounded-md border px-2 py-1 text-center text-xs",
                      activeCardKey === module.module_key
                        ? "border-[hsl(var(--ring))] bg-[hsl(var(--muted))]"
                        : "border-[hsl(var(--border))]",
                    ].join(" ")}
                    onClick={() => handleOpenModule(module)}
                  >
                    {displayModuleName(module.module_name)}
                  </button>
                ))}
                <button
                  type="button"
                  className="ml-auto inline-flex h-7 w-7 items-center justify-center rounded border text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))]"
                  onClick={() => setModuleBarCollapsed(false)}
                  title="展开模块"
                >
                  <ChevronsUpDown size={14} />
                </button>
              </div>
            ) : (
              <div className="relative">
                <button
                  type="button"
                  className="absolute right-0 top-0 z-10 inline-flex h-7 w-7 items-center justify-center rounded border text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))]"
                  onClick={() => setModuleBarCollapsed(true)}
                  title="收起模块"
                >
                  <ChevronsDownUp size={14} />
                </button>
                <div className="grid grid-cols-1 gap-3 pr-10 md:grid-cols-3 xl:grid-cols-6">
                  <button
                    type="button"
                    className={[
                      "rounded-lg border px-4 py-3 text-left text-sm shadow-sm",
                      activeCardKey === "overview"
                        ? "border-[hsl(var(--ring))] bg-[hsl(var(--muted))]"
                        : "border-[hsl(var(--border))] bg-[hsl(var(--card))]",
                    ].join(" ")}
                    onClick={() => {
                      setActiveCardKey("overview")
                      if (activeTopicKey) {
                        navigate(`/factory/${softwareId}/topic/${activeTopicKey}`)
                      }
                    }}
                  >
                    <p className="font-medium">总览</p>
                    <p className="mt-1 text-xs opacity-80">项目模块总览</p>
                  </button>
                  {modules.filter((module) => module.session_id).map((module) => (
                    <div
                      key={module.module_key}
                      className={activeCardKey === module.module_key ? "rounded-lg ring-2 ring-[hsl(var(--ring))]" : ""}
                    >
                      <ModuleCard
                        module={module}
                        onClick={handleOpenModule}
                        progress={getModuleProgress(module, moduleProgressQuery.data)}
                      />
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>

          <div className="mt-3 w-full rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))]">
            {activeCardKey === "overview" ? (
              <div className="p-4 text-sm">
                <p className="font-medium">项目总览</p>
                <p className="mt-2 text-[hsl(var(--muted-foreground))]">
                  当前项目包含 {modules.length} 个模块，可点击上方卡片进入对应模块会话。
                </p>
                <p className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">
                  创建时间：{softwareQuery.data.created_at}
                </p>
                <div className="mt-4 rounded-md border border-[hsl(var(--border))] px-3 py-3">
                  <p className="text-sm font-medium">阶段时间线（试运行）</p>
                  <div className="mt-3 overflow-x-auto">
                    {(() => {
                      const nowMs = Date.now()
                      const startedAtValues = modules.map((module) => {
                        const isRequirements = module.module_key === "requirements_discussion"
                        return module.started_at ?? (isRequirements ? softwareQuery.data.created_at : null)
                      })
                      const timeline = computeTimeline(startedAtValues, nowMs)
                      return (
                        <div className="min-w-[720px]">
                          <div className="grid grid-cols-12 gap-2 text-[10px] text-[hsl(var(--muted-foreground))]">
                            <div className="col-span-3">模块</div>
                            <div
                              className="col-span-9 grid gap-1"
                              style={{ gridTemplateColumns: `repeat(${timeline.slots.length}, minmax(0, 1fr))` }}
                            >
                              {timeline.slots.map((slot) => (
                                <span key={`slot-${slot.index}`} className="truncate" title={slot.fullLabel}>
                                  {slot.label}
                                </span>
                              ))}
                            </div>
                          </div>
                          <div className="mt-2 space-y-2">
                            {modules.map((module) => {
                              const progress = getModuleProgress(module, moduleProgressQuery.data)
                              const isRequirements = module.module_key === "requirements_discussion"
                              const moduleStartMs = toMs(
                                module.started_at ?? (isRequirements ? softwareQuery.data.created_at : null),
                              )
                              const firstOutputMs = toMs(module.first_output_at)
                              return (
                                <div key={`gantt-${module.module_key}`} className="grid grid-cols-12 items-center gap-2">
                                  <div className="col-span-3 min-w-0">
                                    <p className="truncate text-xs">{displayModuleName(module.module_name)}</p>
                                  </div>
                                  <div className="col-span-9">
                                    <div className="relative">
                                      <div
                                        className="grid gap-0"
                                        style={{ gridTemplateColumns: `repeat(${timeline.slots.length}, minmax(0, 1fr))` }}
                                      >
                                        {timeline.slots.map((slot) => {
                                          if (!moduleStartMs) {
                                            return (
                                              <div
                                                key={`${module.module_key}-${slot.index}`}
                                                className="h-5 bg-[hsl(var(--muted))]"
                                              />
                                            )
                                          }
                                          const overlapStart = Math.max(moduleStartMs, slot.startMs)
                                          const overlapEnd = Math.min(nowMs, slot.endMs)
                                          const active = overlapStart < overlapEnd
                                          let className = "bg-[hsl(var(--muted))]"
                                          if (active) {
                                            const greenActive =
                                              firstOutputMs !== null &&
                                              Math.max(firstOutputMs, slot.startMs) < Math.min(nowMs, slot.endMs)
                                            className = greenActive
                                              ? "bg-emerald-500"
                                              : getProgressBarClassName(
                                                  progress === "has_output" ? "in_progress" : progress,
                                                )
                                          }
                                          return (
                                            <div
                                              key={`${module.module_key}-${slot.index}`}
                                              className={["h-5", className].join(" ")}
                                            />
                                          )
                                        })}
                                      </div>
                                    </div>
                                  </div>
                                </div>
                              )
                            })}
                          </div>
                          <div className="mt-3 flex items-center gap-4 text-xs text-[hsl(var(--muted-foreground))]">
                            <div className="flex items-center gap-1.5">
                              <span className="inline-block h-3 w-5 bg-slate-200" />
                              <span>未开始</span>
                            </div>
                            <div className="flex items-center gap-1.5">
                              <span className="inline-block h-3 w-5 bg-sky-500" />
                              <span>进行中</span>
                            </div>
                            <div className="flex items-center gap-1.5">
                              <span className="inline-block h-3 w-5 bg-emerald-500" />
                              <span>初步成果</span>
                            </div>
                          </div>
                        </div>
                      )
                    })()}
                  </div>
                </div>
                <div className="mt-3 grid grid-cols-1 gap-2 md:grid-cols-2 xl:grid-cols-3">
                  {modules.map((module) => (
                    <div key={`overview-${module.module_key}`} className="rounded-md border border-[hsl(var(--border))] px-3 py-2">
                      {(() => {
                        const progress = getModuleProgress(module, moduleProgressQuery.data)
                        return (
                          <div className="flex items-center justify-between gap-2">
                            <p className="font-medium">{displayModuleName(module.module_name)}</p>
                            <span
                              className={[
                                "inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-[10px] font-medium",
                                getProgressClassName(progress),
                              ].join(" ")}
                            >
                              {getProgressLabel(progress)}
                            </span>
                          </div>
                        )
                      })()}
                      <p className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">
                        {module.session_id ? `已绑定会话：${module.session_id}` : "未绑定会话"}
                      </p>
                    </div>
                  ))}
                </div>
                <div className="mt-4 rounded-md border border-[hsl(var(--border))] px-3 py-3">
                  <p className="text-sm font-medium">模块产物</p>
                  <div className="mt-2 grid grid-cols-1 gap-2 md:grid-cols-2 xl:grid-cols-3">
                    {modules.map((module) => (
                      <div
                        key={`overview-output-${module.module_key}`}
                        className="rounded-md border border-[hsl(var(--border))] px-3 py-2"
                      >
                        <p className="text-xs font-medium">{displayModuleName(module.module_name)}</p>
                        {moduleProgressQuery.data?.[module.module_key]?.files.length ? (
                          <div className="mt-1 space-y-1">
                            {buildOutputTree(moduleProgressQuery.data[module.module_key].files).map((node) => (
                              <OutputTreeView
                                key={`${module.module_key}-${node.path}`}
                                node={node}
                                moduleSessionId={module.session_id}
                                onOpenFile={(filePath, fileName) => {
                                  setPreviewSessionId(module.session_id)
                                  setPreviewFilePath(filePath)
                                  setPreviewTitle(fileName)
                                  setPreviewOpen(true)
                                }}
                              />
                            ))}
                          </div>
                        ) : (
                          <p className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">暂无产物</p>
                        )}
                      </div>
                    ))}
                  </div>
                </div>

              </div>
            ) : (
              (() => {
                const module = modules.find((item) => item.module_key === activeCardKey)
                if (!module || !module.session_id) {
                  return (
                    <div className="p-6 text-sm text-[hsl(var(--muted-foreground))]">
                      该模块会话未就绪，请先点击上方模块卡片创建会话。
                    </div>
                  )
                }
                return (
                  <div className="h-[calc(100vh-260px)] rounded-b-lg">
                    <EmbeddedChatShell
                      onShareFile={async (path, name) => {
                        if (!module.session_id) {
                          throw new Error("当前模块会话不存在")
                        }
                        const shareFolder = MODULE_SHARE_FOLDER_NAMES[module.module_key] ?? "未分类"
                        const topicName = module.topic_title ?? ""
                        const targetFolder = topicName ? `${shareFolder}/${topicName}` : shareFolder
                        await sessionsApi.shareFile(module.session_id, path, name, targetFolder)
                        await queryClient.invalidateQueries({
                          queryKey: ["file-tree", module.session_id, ".share"],
                        })
                        await queryClient.invalidateQueries({
                          queryKey: ["file-tree", module.session_id],
                        })
                      }}
                      onSyncShare={async () => {
                        await softwareFactoryApi.syncShare(softwareId)
                      }}
                    />
                  </div>
                )
              })()
            )}
          </div>
        </>
      ) : null}
      {previewOpen ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 px-4">
          <div className="max-h-[85vh] w-full max-w-4xl overflow-hidden rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))]">
            <div className="flex items-center justify-between border-b px-4 py-2">
              <p className="truncate text-sm font-medium">{previewTitle}</p>
              <button
                type="button"
                className="rounded px-2 py-1 text-xs text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))]"
                onClick={() => setPreviewOpen(false)}
              >
                关闭
              </button>
            </div>
            <div className="max-h-[70vh] overflow-auto p-4 text-xs">
              {previewSessionId && previewFilePath ? (
                /\.(png|jpe?g|gif|webp|bmp|svg)$/iu.test(previewFilePath) ? (
                  <img
                    src={getAuthedUrl(
                      `/api/sessions/${previewSessionId}/files/${encodeURIComponent(previewFilePath)}`,
                    )}
                    alt={previewTitle}
                    className="mx-auto max-h-[66vh] max-w-full"
                  />
                ) : (
                  <pre className="whitespace-pre-wrap">{previewContentQuery.data ?? ""}</pre>
                )
              ) : null}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}
