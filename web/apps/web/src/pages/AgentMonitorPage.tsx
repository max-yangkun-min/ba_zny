import { apiFetch, getSocket } from "@/agent"
import { resolveEffectiveTheme, useUiStore } from "@/agent"
import { useQuery } from "@tanstack/react-query"
import {
  ArrowLeft,
  Bot,
  Check,
  FileCode2,
  History,
  Loader2,
  Radio,
} from "lucide-react"
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import { useParams } from "wouter"

import type { FilePreviewScrollTarget } from "./file-preview-scroll"
import { scrollFilePreviewToBottom, shouldScrollFilePreview } from "./file-preview-scroll"

const API = "/api/agent-board"

type AgentBoardProject = {
  id: number
  name: string
  description: string
  workspace_path: string
}

type AgentBoardSession = {
  id: number
  project_id: number
  session_id: string
  session_type: string
  label: string
  solution_id: string
  biz_role_id: string
  created_at: string
}

type AgentBoardFileOp = {
  project_id: number
  session_id: string
  tool_call_id?: string | null
  action: string
  file_path: string
  description?: string | null
  content_preview?: string | null
  final_content?: string | null
  content_delta?: boolean | null
  is_final?: boolean | null
  created_at: string
}

type FileTab = {
  path: string
  action: string
  description: string
  sessionId: string
  lastKey: string
  content: string
  finalContent?: string
  status: "writing" | "done"
  updatedAt: string
}

type StreamQueueItem = {
  content: string
  offset: number
  isFinal: boolean
  finalContent?: string
  resolve: () => void
}

type StreamQueue = {
  items: StreamQueueItem[]
  timer?: ReturnType<typeof setInterval>
}

const STREAM_CHUNK_SIZE = 18
const STREAM_INTERVAL_MS = 45
const TAB_CLOSE_DELAY_MS = 10000
const REPLAY_GROUP_GAP_MS = 220
const MAX_VISIBLE_TABS = 10

async function fetchProject(projectId: string): Promise<AgentBoardProject> {
  return apiFetch<AgentBoardProject>(`${API}/projects/${projectId}`)
}

async function fetchProjectSessions(projectId: string): Promise<AgentBoardSession[]> {
  try {
    return await apiFetch<AgentBoardSession[]>(`${API}/projects/${projectId}/sessions`)
  } catch {
    return []
  }
}

async function fetchProjectFileOps(projectId: string): Promise<AgentBoardFileOp[]> {
  let data: { items?: AgentBoardFileOp[] }
  try {
    data = await apiFetch<{ items?: AgentBoardFileOp[] }>(`${API}/projects/${projectId}/file-ops?limit=200`)
  } catch {
    return []
  }
  return Array.isArray(data.items) ? data.items : []
}

function opLabel(action: string) {
  if (action === "Write") return "写入"
  if (action === "Edit" || action === "MultiEdit") return "编辑"
  if (action === "Grep") return "检索"
  if (action === "Ls") return "浏览"
  return "读取"
}

function relativeTime(value: string) {
  const time = Date.parse(value)
  if (!Number.isFinite(time)) return ""
  const seconds = Math.max(0, Math.floor((Date.now() - time) / 1000))
  if (seconds < 60) return `${seconds} 秒前`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes} 分钟前`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} 小时前`
  return `${Math.floor(hours / 24)} 天前`
}

function fileNameFromPath(path: string) {
  const trimmed = path.replace(/\/+$/, "")
  return trimmed.split("/").pop() || trimmed || "."
}

function fileOpKey(op: AgentBoardFileOp, path: string) {
  return `${op.session_id}:${op.tool_call_id || op.created_at}:${op.action}:${path}`
}

function replayGroupKey(op: AgentBoardFileOp) {
  return `${op.session_id}:${op.created_at}`
}

function groupReplayOps(ops: AgentBoardFileOp[]) {
  const groups: AgentBoardFileOp[][] = []
  for (const op of ops) {
    const lastGroup = groups.at(-1)
    if (lastGroup && replayGroupKey(lastGroup[0]) === replayGroupKey(op)) {
      lastGroup.push(op)
    } else {
      groups.push([op])
    }
  }
  return groups
}

function limitTabs(tabs: FileTab[], preferredActivePath: string) {
  let next = tabs.slice()
  const writingCount = next.filter((tab) => tab.status === "writing").length
  const maxTabs = Math.max(MAX_VISIBLE_TABS, writingCount)
  while (next.length > maxTabs) {
    let removeIndex = findLastTabIndex(
      next,
      (tab) => tab.status === "done" && tab.path !== preferredActivePath,
    )
    if (removeIndex < 0) {
      removeIndex = findLastTabIndex(next, (tab) => tab.status === "done")
    }
    if (removeIndex < 0) {
      return next
    }
    next = next.filter((_, index) => index !== removeIndex)
  }
  return next
}

function findLastTabIndex(tabs: FileTab[], predicate: (tab: FileTab) => boolean) {
  for (let index = tabs.length - 1; index >= 0; index -= 1) {
    if (predicate(tabs[index])) return index
  }
  return -1
}

export function AgentMonitorPage() {
  const { projectId = "" } = useParams<{ projectId: string }>()
  const theme = useUiStore((s) => s.theme)
  const effectiveTheme = resolveEffectiveTheme(theme)
  const isDark = effectiveTheme === "dark"
  const [tabs, setTabs] = useState<FileTab[]>([])
  const [activePath, setActivePath] = useState("")
  const [isReplaying, setIsReplaying] = useState(false)
  const closeTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>())
  const streamTimersRef = useRef(new Set<ReturnType<typeof setInterval>>())
  const streamQueuesRef = useRef(new Map<string, StreamQueue>())

  const projectQuery = useQuery({
    queryKey: ["agent-monitor", "project", projectId],
    queryFn: () => fetchProject(projectId),
    enabled: Boolean(projectId),
  })
  const sessionsQuery = useQuery({
    queryKey: ["agent-monitor", "sessions", projectId],
    queryFn: () => fetchProjectSessions(projectId),
    enabled: Boolean(projectId),
    refetchInterval: 5000,
  })
  const fileOpsQuery = useQuery({
    queryKey: ["agent-monitor", "file-ops", projectId],
    queryFn: () => fetchProjectFileOps(projectId),
    enabled: false,
  })

  const scheduleClose = useCallback((path: string, opKey: string) => {
    const existing = closeTimersRef.current.get(path)
    if (existing) clearTimeout(existing)
    const timer = setTimeout(() => {
      setTabs((current) => {
        const target = current.find((tab) => tab.path === path)
        if (!target || target.lastKey !== opKey || target.status !== "done") return current
        if (current.length <= 10) return current
        const next = current.filter((tab) => tab.path !== path)
        setActivePath((active) => {
          if (active !== path) return active
          return next[0]?.path ?? ""
        })
        return next
      })
      closeTimersRef.current.delete(path)
    }, TAB_CLOSE_DELAY_MS)
    closeTimersRef.current.set(path, timer)
  }, [])

  const markTabDone = useCallback(
    (path: string, opKey: string, finalContent?: string) => {
      setTabs((current) =>
        limitTabs(
          current.map((tab) =>
            tab.path === path
              ? {
                  ...tab,
                  lastKey: opKey,
                  finalContent: finalContent ?? tab.finalContent,
                  status: "done",
                }
              : tab,
          ),
          path,
        ),
      )
      scheduleClose(path, opKey)
    },
    [scheduleClose],
  )

  const enqueueStreamChunk = useCallback(
    (path: string, opKey: string, content: string, isFinal: boolean, finalContent?: string) =>
      new Promise<void>((resolve) => {
        const queue = streamQueuesRef.current.get(opKey) ?? { items: [] }
        queue.items.push({ content, offset: 0, isFinal, finalContent, resolve })
        streamQueuesRef.current.set(opKey, queue)
        if (queue.timer) return

        const timer = setInterval(() => {
          const currentQueue = streamQueuesRef.current.get(opKey)
          const item = currentQueue?.items[0]
          if (!currentQueue || !item) {
            clearInterval(timer)
            streamTimersRef.current.delete(timer)
            streamQueuesRef.current.delete(opKey)
            return
          }

          const chunk = item.content.slice(item.offset, item.offset + STREAM_CHUNK_SIZE)
          item.offset += STREAM_CHUNK_SIZE
          if (chunk) {
            setTabs((current) =>
              current.map((tab) =>
                tab.path === path && tab.lastKey === opKey
                  ? { ...tab, content: `${tab.content}${chunk}`, status: "writing" }
                  : tab,
              ),
            )
          }

          if (item.offset < item.content.length) return

          currentQueue.items.shift()
          item.resolve()
          if (item.isFinal) {
            markTabDone(path, opKey, item.finalContent)
          }
          if (currentQueue.items.length > 0) return

          clearInterval(timer)
          streamTimersRef.current.delete(timer)
          streamQueuesRef.current.delete(opKey)
        }, STREAM_INTERVAL_MS)
        queue.timer = timer
        streamTimersRef.current.add(timer)
      }),
    [markTabDone],
  )

  const streamFileOp = useCallback(
    (op: AgentBoardFileOp, options: { activate?: boolean } = {}) => {
      const content = op.content_preview ?? ""
      if (!content && !op.is_final) return Promise.resolve()
      const path = op.file_path || "."
      const shouldActivate = options.activate ?? true
      const opKey = fileOpKey(op, path)
      const existingClose = closeTimersRef.current.get(path)
      if (existingClose) {
        clearTimeout(existingClose)
        closeTimersRef.current.delete(path)
      }
      if (shouldActivate) {
        setActivePath(path)
      } else {
        setActivePath((current) => current || path)
      }
      setTabs((current) => {
        const existingIndex = current.findIndex((tab) => tab.path === path)
        const next = current.slice()
        if (existingIndex === -1) {
          next.unshift({
            path,
            action: op.action,
            description: op.description || "",
            sessionId: op.session_id,
            lastKey: opKey,
            content: "",
            status: "writing",
            updatedAt: op.created_at,
          })
          return limitTabs(next, path)
        }
        const existing = next[existingIndex]
        const isSameOp = existing.lastKey === opKey
        next[existingIndex] = {
          ...existing,
          action: op.action,
          description: op.description || "",
          sessionId: op.session_id,
          lastKey: opKey,
          content:
            isSameOp || !existing.content || existing.content.endsWith("\n")
              ? existing.content
              : `${existing.content}\n`,
          status: "writing",
          updatedAt: op.created_at,
        }
        return limitTabs(next, path)
      })

      return new Promise<void>((resolve) => {
        if (!content) {
          if (op.is_final) {
            void enqueueStreamChunk(path, opKey, "", true, op.final_content ?? undefined).then(resolve)
            return
          }
          resolve()
          return
        }
        void enqueueStreamChunk(
          path,
          opKey,
          content,
          op.is_final !== false,
          op.final_content ?? undefined,
        ).then(resolve)
      })
    },
    [enqueueStreamChunk],
  )

  useEffect(() => {
    if (!projectId) return
    const socket = getSocket()
    const projectIdNumber = Number(projectId)
    socket.subscribeAgentBoardProject(projectIdNumber)
    const off = socket.onAgentBoardFileOp((event) => {
      if (event.project_id !== projectIdNumber) return
      void streamFileOp(event)
    })
    return () => {
      off()
      socket.unsubscribeAgentBoardProject(projectIdNumber)
    }
  }, [projectId, streamFileOp])

  useEffect(() => {
    return () => {
      for (const timer of closeTimersRef.current.values()) clearTimeout(timer)
      for (const timer of streamTimersRef.current.values()) clearInterval(timer)
      closeTimersRef.current.clear()
      streamTimersRef.current.clear()
      streamQueuesRef.current.clear()
    }
  }, [])

  const sessions = sessionsQuery.data ?? []
  const project = projectQuery.data
  const activeTab = tabs.find((tab) => tab.path === activePath) ?? tabs[0]
  const activeSessionIds = new Set(
    tabs.filter((tab) => tab.status === "writing").map((tab) => tab.sessionId),
  )
  const emptyText = isReplaying ? "正在回放历史文件写入。" : "实时监听中"

  async function handleReplay() {
    if (!projectId) return
    setIsReplaying(true)
    const result = await fileOpsQuery.refetch()
    const replayOps = (result.data ?? [])
      .filter((op) => Boolean(op.content_preview?.trim()))
      .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))
    for (const group of groupReplayOps(replayOps)) {
      await Promise.all(
        group.map((op, index) => streamFileOp(op, { activate: index === 0 })),
      )
      await new Promise((resolve) => setTimeout(resolve, REPLAY_GROUP_GAP_MS))
    }
    setIsReplaying(false)
  }

  return (
    <main className="flex h-screen flex-col overflow-hidden bg-[hsl(var(--background))] text-[hsl(var(--foreground))]">
      <div className="flex items-center justify-between gap-4 border-b border-[hsl(var(--border))] bg-[hsl(var(--card))] px-5 py-1.5">
        <div className="flex min-w-0 items-center gap-2.5">
          <button
            type="button"
            className="shrink-0 rounded-md border border-[hsl(var(--border))] p-1 text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
            onClick={() => window.history.back()}
            title="返回项目"
          >
            <ArrowLeft size={14} />
          </button>
          <span className="grid h-6 w-6 shrink-0 place-items-center rounded-md bg-[hsl(var(--primary))] text-xs font-extrabold text-[hsl(var(--primary-foreground))]">
            {project ? project.name.charAt(0).toUpperCase() : "?"}
          </span>
          <div className="min-w-0">
            <h2 className="truncate text-sm font-bold">
              {project?.name ?? "加载中..."}
            </h2>
            <div className="text-[11px] text-[hsl(var(--muted-foreground))]">文件写入监控</div>
          </div>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-1.5">
          {project?.workspace_path ? (
            <span
              className="truncate rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--muted))] px-2 py-0.5 font-mono text-xs font-semibold text-[hsl(var(--muted-foreground))]"
              title={project.workspace_path}
            >
              {project.workspace_path}
            </span>
          ) : null}
          <button
            type="button"
            onClick={() => void handleReplay()}
            disabled={fileOpsQuery.isFetching || isReplaying}
            className="flex h-7 items-center gap-1.5 rounded-md border border-[hsl(var(--border))] px-2 text-xs font-semibold text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))] disabled:cursor-not-allowed disabled:opacity-60"
          >
            {fileOpsQuery.isFetching || isReplaying ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <History className="h-3.5 w-3.5" />
            )}
            回溯
          </button>
          <div className="flex h-7 items-center gap-1.5 rounded-full border border-[hsl(var(--swf-success)/0.3)] bg-[hsl(var(--swf-success-soft))] px-2.5 text-[hsl(var(--swf-success))] text-xs font-semibold">
            <Radio className="h-3.5 w-3.5 animate-pulse" />
            实时监听
          </div>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-hidden bg-[hsl(var(--muted))]/50 p-3">
        <section className="grid h-full min-w-0 grid-cols-[240px_minmax(0,1fr)] gap-3">
          <aside className="flex min-h-0 flex-col rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-3">
            <div className="mb-3 flex items-center gap-2 text-[12px] font-medium text-[hsl(var(--foreground))]">
              <Bot className="h-3.5 w-3.5 text-[hsl(var(--muted-foreground))]" />
              智能体会话
            </div>
            <div className="min-h-0 flex-1 space-y-1.5 overflow-auto">
              {sessions.map((session) => (
                <div
                  key={session.session_id}
                  className="rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] p-2.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="truncate text-[12px] font-medium">
                      {session.label || session.session_type || "未命名会话"}
                    </div>
                    <span
                      className={
                        activeSessionIds.has(session.session_id)
                          ? "h-2 w-2 rounded-full bg-[hsl(var(--swf-success))]"
                          : "h-2 w-2 rounded-full bg-[hsl(var(--muted-foreground))]/40"
                      }
                    />
                  </div>
                  <div className="mt-1 truncate text-[11px] text-[hsl(var(--muted-foreground))]">
                    {session.session_id}
                  </div>
                </div>
              ))}
              {sessions.length === 0 ? (
                <div className="rounded-md border border-[hsl(var(--border))] border-dashed p-3 text-[12px] text-[hsl(var(--muted-foreground))]">
                  还没有会话。
                </div>
              ) : null}
            </div>
          </aside>

          <section className="flex min-h-0 min-w-0 flex-col rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-3">
            <div className="mb-3 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2 text-[12px] font-medium">
                <FileCode2 className="h-3.5 w-3.5 text-[hsl(var(--swf-success))]" />
                文件写入
              </div>
              <div className="text-[12px] text-[hsl(var(--muted-foreground))]">{tabs.length} 个正在显示的文件</div>
            </div>
            {tabs.length > 0 ? (
              <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--background))]">
                <div className="flex min-w-0 shrink-0 gap-1 overflow-x-auto border-[hsl(var(--border))] border-b bg-[hsl(var(--muted))]/60 px-2 pt-1.5">
                  {tabs.map((tab) => (
                    <button
                      key={tab.path}
                      type="button"
                      onClick={() => setActivePath(tab.path)}
                      className={
                        activeTab?.path === tab.path
                          ? "flex max-w-[240px] items-center gap-1.5 rounded-t-md border-[hsl(var(--border))] border-x border-t bg-[hsl(var(--background))] px-2.5 py-1.5 text-left text-[12px]"
                          : "flex max-w-[200px] items-center gap-1.5 rounded-t-md px-2.5 py-1.5 text-left text-[12px] text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
                      }
                      title={tab.path}
                    >
                      {tab.status === "writing" ? (
                        <span className="h-2 w-2 shrink-0 rounded-full bg-[hsl(var(--swf-success))]" />
                      ) : (
                        <Check className="h-3 w-3 shrink-0 text-[hsl(var(--swf-success))]" />
                      )}
                      <span className="truncate font-mono">{fileNameFromPath(tab.path)}</span>
                    </button>
                  ))}
                </div>
                {activeTab ? <FileEditorTab tab={activeTab} isDark={isDark} /> : null}
              </div>
            ) : (
              <div className="flex min-h-0 flex-1 items-center justify-center rounded-lg border border-[hsl(var(--border))] border-dashed text-[12px] text-[hsl(var(--muted-foreground))]">
                {emptyText}
              </div>
            )}
          </section>
        </section>
      </div>
    </main>
  )
}

function FileEditorTab({ tab, isDark }: { tab: FileTab; isDark: boolean }) {
  const scrollerRef = useRef<HTMLDivElement | null>(null)
  const lastScrollTargetRef = useRef<FilePreviewScrollTarget>({
    path: "",
    content: "",
    mode: "writing",
  })
  const displayedContent = tab.status === "done" ? finalDisplayContent(tab) : tab.content

  useLayoutEffect(() => {
    const currentTarget = { path: tab.path, content: displayedContent, mode: tab.status }
    const lastTarget = lastScrollTargetRef.current
    if (!shouldScrollFilePreview(lastTarget, currentTarget)) return
    lastScrollTargetRef.current = currentTarget
    const scroller = scrollerRef.current
    if (!scroller) return
    scrollFilePreviewToBottom(scroller)
  })

  return (
    <article className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="rounded bg-[hsl(var(--muted))] px-2 py-0.5 text-[11px] text-[hsl(var(--muted-foreground))]">
              {opLabel(tab.action)}
            </span>
            <span
              className={
                tab.status === "writing"
                  ? "rounded bg-[hsl(var(--swf-success-soft))] px-2 py-0.5 text-[11px] text-[hsl(var(--swf-success))]"
                  : "rounded bg-[hsl(var(--muted))] px-2 py-0.5 text-[11px] text-[hsl(var(--muted-foreground))]"
              }
            >
              {tab.status === "writing" ? "正在写入" : "写入完成"}
            </span>
            <span className="truncate font-mono text-[12px]">{tab.path}</span>
          </div>
          {tab.description ? (
            <div className="mt-1 truncate text-[11px] text-[hsl(var(--muted-foreground))]">{tab.description}</div>
          ) : null}
        </div>
        <span className="shrink-0 text-[11px] text-[hsl(var(--muted-foreground))]">{relativeTime(tab.updatedAt)}</span>
      </div>
      <div
        ref={scrollerRef}
        className={
          isDark
            ? "min-h-0 flex-1 overflow-auto bg-[#0d1117] p-3 font-mono text-[11px] leading-[18px]"
            : "min-h-0 flex-1 overflow-auto bg-[#f6f8fa] p-3 font-mono text-[11px] leading-[18px]"
        }
      >
        <FileContentPreview tab={tab} isDark={isDark} />
      </div>
    </article>
  )
}

function FileContentPreview({ tab, isDark }: { tab: FileTab; isDark: boolean }) {
  if (tab.status === "done") {
    return (
      <div
        className={
          isDark
            ? "max-w-full overflow-hidden rounded-md bg-[#010409] py-2 text-[#c9d1d9]"
            : "max-w-full overflow-hidden rounded-md bg-white py-2 text-[#24292f]"
        }
      >
        <LineNumberedCode content={finalDisplayContent(tab)} isDark={isDark} />
      </div>
    )
  }
  if (tab.action === "Write") {
    return (
      <pre
        className={
          isDark
            ? "max-w-full whitespace-pre-wrap break-words rounded-md bg-[#033a16] p-2.5 text-[#aff5b4]"
            : "max-w-full whitespace-pre-wrap break-words rounded-md bg-[#dafbe1] p-2.5 text-[#0f2419]"
        }
      >
        {tab.content}
      </pre>
    )
  }
  if (tab.action === "Edit" || tab.action === "MultiEdit") {
    const lines = tab.content.split("\n").filter((line) => !line.startsWith("# edit "))
    return (
      <pre
        className={
          isDark
            ? "max-w-full whitespace-pre-wrap break-words rounded-md border border-[#30363d] bg-[#010409] py-2"
            : "max-w-full whitespace-pre-wrap break-words rounded-md border border-[#d0d7de] bg-white py-2"
        }
      >
        {lines.map((line, index) => {
          const className = line.startsWith("+ ")
            ? isDark
              ? "block bg-[#033a16] px-3 text-[#aff5b4]"
              : "block bg-[#dafbe1] px-3 text-[#116329]"
            : line.startsWith("- ")
              ? isDark
                ? "block bg-[#67060c] px-3 text-[#ffdcd7]"
                : "block bg-[#ffebe9] px-3 text-[#82071e]"
              : isDark
                ? "block px-3 text-[#c9d1d9]"
                : "block px-3 text-[#24292f]"
          const displayLine = line.startsWith("+ ") || line.startsWith("- ") ? line.slice(2) : line
          return (
            <span key={`${index}:${line}`} className={className}>
              {displayLine}
            </span>
          )
        })}
      </pre>
    )
  }
  return (
    <pre className={isDark ? "max-w-full whitespace-pre-wrap break-words text-[#c9d1d9]" : "max-w-full whitespace-pre-wrap break-words text-[#24292f]"}>
      {tab.content}
    </pre>
  )
}

function finalDisplayContent(tab: FileTab) {
  if (tab.finalContent != null) {
    return tab.finalContent
  }
  if (tab.action !== "Edit" && tab.action !== "MultiEdit") {
    return tab.content
  }
  return tab.content
    .split("\n")
    .filter((line) => line.startsWith("+ "))
    .map((line) => line.slice(2))
    .join("\n")
}

function LineNumberedCode({ content, isDark }: { content: string; isDark: boolean }) {
  const lines = content ? content.split("\n") : [""]
  return (
    <pre className="m-0 max-w-full">
      {lines.map((line, index) => (
        <span key={`${index}:${line}`} className="flex min-w-0">
          <span
            className={
              isDark
                ? "w-10 shrink-0 select-none pr-2 text-right text-[#6e7681]"
                : "w-10 shrink-0 select-none pr-2 text-right text-[#8c959f]"
            }
          >
            {index + 1}
          </span>
          <span className="min-w-0 flex-1 whitespace-pre-wrap break-words">{line || " "}</span>
        </span>
      ))}
    </pre>
  )
}
