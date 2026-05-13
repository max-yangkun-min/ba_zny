import {
  apiFetchText,
  getAuthedUrl,
  getSocket,
  MarkdownContent,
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
  type ModuleStatus,
  MODULE_SOLUTION_MAP,
  getModuleStatus,
  getStatusBarClassName,
  getStatusClassName,
  getStatusLabel,
  parseModuleTimeline,
} from "./software-factory-utils"

type ModuleItem = {
  module_key: string
  module_name: string
  enabled: boolean
  required: boolean
  session_id: string | null
  sub_key?: string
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

function moduleIdentity(module: Pick<ModuleItem, "module_key" | "sub_key">): string {
  return `${module.module_key}::${module.sub_key ?? "default"}`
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

type TimelineUnit = "ten_minute" | "hour" | "day" | "month"
type TimelineSlot = { index: number; startMs: number; endMs: number; label: string; fullLabel: string }
type TimelineEventPoint = { atMs: number; status: string }

function toMs(value: string | null | undefined): number | null {
  if (!value) return null
  const ms = new Date(value).getTime()
  return Number.isNaN(ms) ? null : ms
}

function parseTimelineEventPoints(timelineJson: string | undefined | null): TimelineEventPoint[] {
  if (!timelineJson) return []
  try {
    const events = JSON.parse(timelineJson)
    if (!Array.isArray(events)) return []
    const points = events
      .map((item) => {
        if (!item || typeof item !== "object") return null
        const at = toMs(String((item as { at?: unknown }).at ?? ""))
        const status = String((item as { status?: unknown }).status ?? "").trim()
        if (!at || !status) return null
        const normalizedStatus = status === "has_output" ? "first_output" : status
        return { atMs: at, status: normalizedStatus }
      })
      .filter((item): item is TimelineEventPoint => item !== null)
      .sort((a, b) => a.atMs - b.atMs)
    const deduped: TimelineEventPoint[] = []
    for (const point of points) {
      const last = deduped[deduped.length - 1]
      if (last && last.status === point.status) continue
      deduped.push(point)
    }
    return deduped
  } catch {
    return []
  }
}

function getStatusBarColor(status: ModuleStatus): string {
  switch (status) {
    case "unassigned":
    case "not_started":
      return "#e2e8f0"
    case "in_progress":
      return "#0ea5e9"
    case "first_output":
      return "#eab308"
    case "artifact_submitted":
      return "#f97316"
    case "in_review":
      return "#a855f7"
    case "completed":
      return "#10b981"
    default:
      return "#e2e8f0"
  }
}

function getStatusAtTime(points: TimelineEventPoint[], t: number): ModuleStatus {
  if (points.length === 0) return "not_started"
  let latestIndex = -1
  for (let i = 0; i < points.length; i += 1) {
    if (points[i].atMs <= t) latestIndex = i
    else break
  }
  if (latestIndex < 0) return "not_started"
  const latest = points[latestIndex]
  const status = latest.status as ModuleStatus
  if (status === "completed" && t > latest.atMs) {
    return "not_started"
  }
  return status
}

function buildSlotBackground(
  points: TimelineEventPoint[],
  slot: TimelineSlot,
  renderEndMs: number,
): { background?: string; hoverLabel: string } {
  const refMs = Math.min(slot.endMs - 1, renderEndMs)
  const inSlotPoints = points.filter((item) => item.atMs >= slot.startMs && item.atMs < slot.endMs)
  const point = inSlotPoints[inSlotPoints.length - 1] ?? null
  const rangeLabel = `${new Date(slot.startMs).toLocaleString("zh-CN", { hour12: false })} ~ ${new Date(slot.endMs).toLocaleString("zh-CN", { hour12: false })}`
  const hoverLabel = point
    ? `${rangeLabel} · ${getStatusLabel(point.status as ModuleStatus)}`
    : `${rangeLabel} · 空白`

  const markers = points
    .filter((item) => item.atMs > slot.startMs && item.atMs < slot.endMs)
    .map((item) => item.atMs)
  const bounds = [slot.startMs, ...markers, slot.endMs]
  if (bounds.length <= 2) return { hoverLabel }

  const parts: string[] = []
  const completedPoint = inSlotPoints.find((item) => item.status === "completed")
  for (let i = 0; i < bounds.length - 1; i += 1) {
    const segStart = bounds[i]
    const segEnd = bounds[i + 1]
    const mid = segStart + (segEnd - segStart) / 2
    const status = getStatusAtTime(points, mid)
    const startPct = ((segStart - slot.startMs) / (slot.endMs - slot.startMs)) * 100
    const endPct = ((segEnd - slot.startMs) / (slot.endMs - slot.startMs)) * 100
    const color = getStatusBarColor(status)
    parts.push(`${color} ${startPct.toFixed(2)}% ${endPct.toFixed(2)}%`)
  }
  const base = `linear-gradient(to right, ${parts.join(", ")})`
  if (!completedPoint) return { background: base, hoverLabel }
  const completedPct = ((completedPoint.atMs - slot.startMs) / (slot.endMs - slot.startMs)) * 100
  const markerWidth = 10
  const markerStart = Math.max(0, completedPct - markerWidth / 2)
  const markerEnd = Math.min(100, completedPct + markerWidth / 2)
  const marker = `linear-gradient(to right, transparent ${markerStart.toFixed(2)}%, #10b981 ${markerStart.toFixed(2)}% ${markerEnd.toFixed(2)}%, transparent ${markerEnd.toFixed(2)}%)`
  return { background: `${marker}, ${base}`, hoverLabel }
}

function computeTimeline(
  startedAtValues: Array<string | null>,
  nowMs: number,
): { unit: TimelineUnit; slots: TimelineSlot[] } {
  const starts = startedAtValues.map((v) => toMs(v)).filter((v): v is number => v !== null)
  const startMs = starts.length > 0 ? Math.min(...starts) : nowMs
  const rangeMs = Math.max(1, nowMs - startMs)
  const oneMinute = 60_000
  const tenMinutes = 10 * oneMinute
  const oneHour = 3600_000
  const oneDay = 24 * oneHour
  const unit: TimelineUnit =
    rangeMs <= 6 * oneHour ? "ten_minute" : rangeMs < oneDay ? "hour" : rangeMs < 30 * oneDay ? "day" : "month"
  const maxCols = unit === "ten_minute" ? 36 : unit === "hour" ? 20 : unit === "day" ? 24 : 12
  const baseMs = unit === "ten_minute" ? tenMinutes : unit === "hour" ? oneHour : unit === "day" ? oneDay : 30 * oneDay
  const count = Math.min(Math.max(Math.ceil(rangeMs / baseMs), 1), maxCols)
  const stepMs = rangeMs / count
  const slots: TimelineSlot[] = Array.from({ length: count }).map((_, index) => {
    const s = startMs + stepMs * index
    const e = index === count - 1 ? nowMs + 1 : startMs + stepMs * (index + 1)
    const d = new Date(s)
    const fullLabel = d.toLocaleString("zh-CN", { hour12: false })
    const label =
      unit === "ten_minute"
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
}: {
  module: ModuleItem
  onClick: (module: ModuleItem) => void
}) {
  const status = getModuleStatus(module.timeline_json, module.session_id)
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
            getStatusClassName(status),
          ].join(" ")}
        >
          {getStatusLabel(status)}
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
  const [previewView, setPreviewView] = useState<"render" | "source">("render")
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
          return {
            module_key: item.module_key,
            module_name: item.module_name,
            enabled: item.enabled,
            required: item.required,
            order_index: item.order_index,
            session_id: item.session_id,
            topic_key: item.topic_key,
            topic_title: item.topic_title,
            topic_description: item.topic_description,
            sub_key: item.sub_key,
            timeline_json: item.timeline_json,
          } as ModuleItem & { order_index: number }
        })
        .sort((a, b) => (a.order_index ?? 0) - (b.order_index ?? 0))
    }
    return []
  }, [activeTopicKey, routeTopicKey, softwareQuery.data?.topic_modules])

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
    const cardKey = `${matched.module_key}::${matched.sub_key ?? "default"}`
    if (activeCardKey !== cardKey) {
      setActiveCardKey(cardKey)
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
    const cardKey = moduleIdentity(matchedModule)
    setActiveCardKey(cardKey)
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
      if (!module.topic_key) throw new Error("模块 topic 缺失")
      await softwareFactoryApi.bindTopicModuleSession(
        software.id,
        module.topic_key,
        module.module_key,
        created.session_id,
      )
      return created.session_id
    },
    onSuccess: (sessionId, module) => {
      void queryClient.invalidateQueries({ queryKey: ["software-factory", "software", softwareId] })
      setActiveCardKey(moduleIdentity(module))
      if (activeTopicKey) {
        navigate(`/factory/${softwareId}/topic/${activeTopicKey}/${sessionId}`)
      }
      void queryClient.setQueryData(
        ["software-factory", "software", softwareId],
        (previous: Awaited<ReturnType<typeof softwareFactoryApi.getSoftware>> | undefined) => {
          if (!previous) return previous
          return {
            ...previous,
            topic_modules: previous.topic_modules.map((item) =>
              item.module_key === module.module_key
                && item.topic_key === module.topic_key
                && (item.sub_key ?? "default") === (module.sub_key ?? "default")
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

  const submitReviewMutation = useMutation({
    mutationFn: async (module: ModuleItem) => {
      if (!module.topic_key) throw new Error("缺少 topic_key")
      return softwareFactoryApi.submitModuleForReview(
        softwareId,
        module.topic_key,
        module.module_key,
        module.sub_key ?? "default",
      )
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["software-factory", "software", softwareId] })
    },
    onError: (error) => {
      alert(error instanceof Error ? error.message : "提交审核失败")
    },
  })

  const completeModuleMutation = useMutation({
    mutationFn: async (module: ModuleItem) => {
      if (!module.topic_key) throw new Error("缺少 topic_key")
      return softwareFactoryApi.completeModule(
        softwareId,
        module.topic_key,
        module.module_key,
        module.sub_key ?? "default",
      )
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["software-factory", "software", softwareId] })
    },
    onError: (error) => {
      alert(error instanceof Error ? error.message : "标记完成失败")
    },
  })

  const requirementsModule = useMemo(
    () => modules.find((item) => item.module_key === "requirements_discussion") ?? null,
    [modules],
  )

  const selectedModule = useMemo(
    () =>
      modules.find((item) => moduleIdentity(item) === activeCardKey)
      ?? modules.find((item) => item.session_id === activeCardKey)
      ?? null,
    [activeCardKey, modules],
  )
  const activeTopicDescription = useMemo(() => {
    const first = modules.find((item) => Boolean(item.topic_description))
    return first?.topic_description ?? ""
  }, [modules])
  const moduleFilesQuery = useQuery({
    queryKey: ["software-factory", "module-files", softwareId, softwareQuery.data?.updated_at ?? ""],
    queryFn: async () => {
      const listAllFiles = async (sessionId: string, rootPath: string): Promise<OutputFile[]> => {
        const walk = async (path: string): Promise<OutputFile[]> => {
          const entries = await sessionsApi.listDir(sessionId, path)
          const files: OutputFile[] = []
          for (const entry of entries) {
            if (entry.is_dir) {
              files.push(...(await walk(entry.path)))
            } else {
              files.push({ name: entry.name, path: entry.path })
            }
          }
          return files
        }
        try {
          return await walk(rootPath)
        } catch {
          return []
        }
      }

      const rows = await Promise.all(
        modules.map(async (module) => {
          const moduleId = moduleIdentity(module)
          if (!module.session_id) {
            return [moduleId, [] as OutputFile[]] as const
          }
          const shareFolder = MODULE_SHARE_FOLDER_NAMES[module.module_key] ?? "未分类"
          const topicName = module.topic_title ?? ""
          const primaryPath = topicName ? `.share/${topicName}/${shareFolder}` : `.share/${shareFolder}`
          const legacyPath = topicName ? `.share/${shareFolder}/${topicName}` : `.share/${shareFolder}`
          try {
            const primaryFiles = await listAllFiles(module.session_id, primaryPath)
            const legacyFiles = legacyPath === primaryPath
              ? []
              : await listAllFiles(module.session_id, legacyPath)
            const mergedMap = new Map<string, OutputFile>()
            for (const file of [...primaryFiles, ...legacyFiles]) {
              if (!mergedMap.has(file.path)) mergedMap.set(file.path, file)
            }
            return [moduleId, Array.from(mergedMap.values())] as const
          } catch {
            if (legacyPath !== primaryPath) {
              const legacyFiles = await listAllFiles(module.session_id, legacyPath)
              return [moduleId, legacyFiles] as const
            }
            return [moduleId, [] as OutputFile[]] as const
          }
        }),
      )
      return Object.fromEntries(rows) as Record<string, OutputFile[]>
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
      setActiveCardKey(moduleIdentity(module))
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
                    "w-16 rounded-md border px-1.5 py-1 text-center text-xs",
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
                    key={`mini-${moduleIdentity(module)}`}
                    type="button"
                    className={[
                      "w-16 rounded-md border px-1.5 py-1 text-center text-xs",
                      activeCardKey === moduleIdentity(module) || activeCardKey === module.session_id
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
                      "rounded-lg border px-3 py-2.5 text-left text-sm shadow-sm",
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
                    <p className="mt-1 text-xs opacity-80">模块进展总览</p>
                  </button>
                  {modules.filter((module) => module.session_id).map((module) => (
                    <div
                      key={moduleIdentity(module)}
                      className={activeCardKey === moduleIdentity(module) || activeCardKey === module.session_id ? "rounded-lg ring-2 ring-[hsl(var(--ring))]" : ""}
                    >
                      <ModuleCard
                        module={module}
                        onClick={handleOpenModule}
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
                <p className="font-medium">{topicGroups.find((item) => item.topic_key === activeTopicKey)?.topic_title ?? "总览"}</p>
                {activeTopicDescription ? (
                  <p className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">
                    {activeTopicDescription}
                  </p>
                ) : null}
                <div className="mt-4 rounded-md border border-[hsl(var(--border))] px-3 py-3">
                  <p className="text-sm font-medium">阶段时间线（试运行）</p>
                  <p className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">
                    创建时间：{softwareQuery.data.created_at}
                  </p>
                  <div className="mt-3 overflow-x-auto">
                    {(() => {
                      const nowMs = Date.now()
                      const startedAtValues = modules.map((module) => {
                        const isRequirements = module.module_key === "requirements_discussion"
                        const parsed = parseModuleTimeline(module.timeline_json)
                        return parsed.startedAt ?? (isRequirements ? softwareQuery.data.created_at : null)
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
                              const points = parseTimelineEventPoints(module.timeline_json)
                              const moduleStartMs = points.length > 0 ? points[0].atMs : null
                              const moduleEndMs = points.length > 0 ? points[points.length - 1].atMs : nowMs
                              return (
                                <div key={`gantt-${moduleIdentity(module)}`} className="grid grid-cols-12 items-center gap-2">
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
                                                key={`${moduleIdentity(module)}-${slot.index}`}
                                                className={["h-5", getStatusBarClassName("not_started")].join(" ")}
                                              />
                                            )
                                          }
                                          const overlapStart = Math.max(moduleStartMs, slot.startMs)
                                          const overlapEnd = Math.min(moduleEndMs, slot.endMs)
                                          const active = overlapStart < overlapEnd
                                          let className = getStatusBarClassName("not_started")
                                          let background: string | undefined
                                          if (active) {
                                            const refMs = Math.min(slot.endMs - 1, moduleEndMs)
                                            const point = [...points].reverse().find((item) => item.atMs <= refMs)
                                            if (point) {
                                              const status = point.status as ReturnType<typeof getModuleStatus>
                                              if (status === "completed") {
                                                const inCompletedSlot =
                                                  point.atMs >= slot.startMs && point.atMs < slot.endMs
                                                className = inCompletedSlot
                                                  ? getStatusBarClassName(status)
                                                  : "bg-[hsl(var(--muted))]"
                                              } else {
                                                className = getStatusBarClassName(status)
                                              }
                                            }
                                            const split = buildSlotBackground(points, slot, moduleEndMs)
                                            background = split.background
                                          }
                                          const split = buildSlotBackground(points, slot, moduleEndMs)
                                          return (
                                            <div
                                              key={`${moduleIdentity(module)}-${slot.index}`}
                                              className={["h-5", className].join(" ")}
                                              style={background ? { background } : undefined}
                                              title={split.hoverLabel}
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
                            {(
                              [
                                ["not_started", "未开始"],
                                ["in_progress", "进行中"],
                                ["first_output", "初步成果"],
                                ["artifact_submitted", "持续产出"],
                                ["in_review", "审核中"],
                                ["completed", "已完成"],
                              ] as const
                            ).map(([status, label]) => (
                              <div key={`legend-${status}`} className="flex items-center gap-1.5">
                                <span className={["inline-block h-3 w-5", getStatusBarClassName(status)].join(" ")} />
                                <span>{label}</span>
                              </div>
                            ))}
                          </div>
                        </div>
                      )
                    })()}
                  </div>
                </div>
                <div className="mt-4 rounded-md border border-[hsl(var(--border))] px-3 py-3">
                  <p className="text-sm font-medium">产物审阅</p>
                  <div className="mt-2 grid grid-cols-1 gap-2 md:grid-cols-2 xl:grid-cols-3">
                    {modules
                      .filter(
                        (module) =>
                          Boolean(module.session_id) ||
                          Boolean(moduleFilesQuery.data?.[moduleIdentity(module)]?.length),
                      )
                      .map((module) => (
                      <div
                        key={`overview-output-${moduleIdentity(module)}`}
                        className="group rounded-md border border-[hsl(var(--border))] px-3 py-2"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="min-w-0 flex items-center gap-2">
                            <p className="text-xs font-medium">{displayModuleName(module.module_name)}</p>
                            {(() => {
                              const status = getModuleStatus(module.timeline_json, module.session_id)
                              return (
                                <span
                                  className={[
                                    "inline-flex shrink-0 items-center rounded-sm px-1.5 py-0.5 text-[10px] font-medium",
                                    getStatusClassName(status),
                                  ].join(" ")}
                                >
                                  {getStatusLabel(status)}
                                </span>
                              )
                            })()}
                          </div>
                          <div className="flex items-center gap-1 opacity-0 transition-opacity group-hover:opacity-100">
                            {moduleFilesQuery.data?.[moduleIdentity(module)]?.length ? (
                              <button
                                type="button"
                                className="rounded-sm border px-1.5 py-0.5 text-[10px] text-[hsl(var(--foreground)/0.72)]"
                                onClick={() => submitReviewMutation.mutate(module)}
                                disabled={submitReviewMutation.isPending}
                              >
                                提交审核
                              </button>
                            ) : (
                              <button
                                type="button"
                                disabled
                                className="cursor-not-allowed rounded-sm border px-1.5 py-0.5 text-[10px] text-[hsl(var(--muted-foreground))]"
                                title="有产物后可提交审核"
                              >
                                提交审核
                              </button>
                            )}
                            <button
                              type="button"
                              className="rounded-sm border px-1.5 py-0.5 text-[10px] text-[hsl(var(--foreground)/0.72)]"
                              onClick={() => completeModuleMutation.mutate(module)}
                              disabled={completeModuleMutation.isPending}
                            >
                              标记完成
                            </button>
                          </div>
                        </div>
                        {moduleFilesQuery.data?.[moduleIdentity(module)]?.length ? (
                          <div className="mt-1 space-y-1">
                            {buildOutputTree(moduleFilesQuery.data[moduleIdentity(module)]).map((node) => (
                              <OutputTreeView
                                key={`${moduleIdentity(module)}-${node.path}`}
                                node={node}
                                moduleSessionId={module.session_id}
                                onOpenFile={(filePath, fileName) => {
                                  setPreviewSessionId(module.session_id)
                                  setPreviewFilePath(filePath)
                                  setPreviewTitle(fileName)
                                  setPreviewView("render")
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
                const module = selectedModule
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
                        const targetFolder = topicName ? `${topicName}/${shareFolder}` : shareFolder
                        await sessionsApi.shareFile(module.session_id, path, name, targetFolder)
                        await queryClient.invalidateQueries({
                          queryKey: ["file-tree", module.session_id, ".share"],
                        })
                        await queryClient.invalidateQueries({
                          queryKey: ["file-tree", module.session_id],
                        })
                        await queryClient.invalidateQueries({
                          queryKey: ["software-factory", "software", softwareId],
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
              <div className="flex items-center gap-2">
                {(() => {
                  const ext = (previewFilePath ?? "").split(".").pop()?.toLowerCase() ?? ""
                  const supportsDual = ext === "md" || ext === "markdown" || ext === "html" || ext === "htm"
                  if (!supportsDual) return null
                  return (
                    <div className="inline-flex items-center rounded border p-0.5 text-xs">
                      <button
                        type="button"
                        className={`rounded px-2 py-1 ${previewView === "render" ? "bg-[hsl(var(--muted))]" : "text-[hsl(var(--muted-foreground))]"}`}
                        onClick={() => setPreviewView("render")}
                      >
                        渲染
                      </button>
                      <button
                        type="button"
                        className={`rounded px-2 py-1 ${previewView === "source" ? "bg-[hsl(var(--muted))]" : "text-[hsl(var(--muted-foreground))]"}`}
                        onClick={() => setPreviewView("source")}
                      >
                        源码
                      </button>
                    </div>
                  )
                })()}
                <button
                  type="button"
                  className="rounded px-2 py-1 text-xs text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))]"
                  onClick={() => setPreviewOpen(false)}
                >
                  关闭
                </button>
              </div>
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
                  (() => {
                    const ext = previewFilePath.split(".").pop()?.toLowerCase() ?? ""
                    const content = previewContentQuery.data ?? ""
                    const isHtml = ext === "html" || ext === "htm"
                    const isMd = ext === "md" || ext === "markdown"
                    if (isHtml && previewView === "render") {
                      return (
                        <iframe
                          className="h-[66vh] w-full rounded border bg-white"
                          sandbox="allow-same-origin"
                          srcDoc={content}
                          title={previewTitle}
                        />
                      )
                    }
                    if (isMd && previewView === "render") {
                      return (
                        <MarkdownContent className="prose prose-sm max-w-none dark:prose-invert">
                          {content}
                        </MarkdownContent>
                      )
                    }
                    return <pre className="whitespace-pre-wrap">{content}</pre>
                  })()
                )
              ) : null}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}
