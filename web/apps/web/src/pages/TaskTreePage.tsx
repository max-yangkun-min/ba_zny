import { apiFetchResponse, useAuthStore } from "@/agent"
import { AgentBoardPanel } from "@/components/agent-board/AgentBoardPanel"
import { Button } from "@blade-hq/ui/composites/button"
import { useQuery } from "@tanstack/react-query"
import { Background, Controls, type Node, ReactFlow, ReactFlowProvider, useReactFlow } from "@xyflow/react"
import "@xyflow/react/dist/style.css"
import { eliteDesignStudioPath } from "@/lib/design-sessions"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { toast } from "sonner"
import { useLocation, useRoute } from "wouter"
import { queryKeys } from "@/lib/query-keys"
import { buildTaskChatDraft, fetchJson } from "./task-tree/api"
import { buildGraph, nodesBounds } from "./task-tree/graph"
import { nodeTypes } from "./task-tree/nodes"
import { API, type ProjectMeta, type TaskStartInput, type TreeSession, type TreeTask } from "./task-tree/types"
import { useWasdPan } from "./task-tree/useWasdPan"


function TaskTreeInner({
  projectId,
  embedded = false,
  onTaskClick,
}: {
  projectId: string
  embedded?: boolean
  onTaskClick?: (taskId: number) => void
}) {
  const [, navigate] = useLocation()
  const flowWrapperRef = useRef<HTMLDivElement>(null)
  const didFitRef = useRef(false)
  const extentRef = useRef<[[number, number], [number, number]]>([
    [Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY],
    [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY],
  ])
  const { setViewport } = useReactFlow()
  const currentUserId = useAuthStore((s) => s.user?.id)
  const [dialogTaskId, setDialogTaskId] = useState<number | null>(null)
  const [createTaskOpen, setCreateTaskOpen] = useState(false)
  const [createTaskOrigin, setCreateTaskOrigin] = useState<string | null>(null)
  const openCreateTask = useCallback((originSessionId: string | null) => {
    setCreateTaskOrigin(originSessionId)
    setCreateTaskOpen(true)
  }, [])
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() => new Set())
  const [animOn, setAnimOn] = useState(false)
  const [lastExpandedId, setLastExpandedId] = useState<string | null>(null)
  const toggleCollapse = useCallback((nodeId: string) => {
    setCollapsedIds((current) => {
      const next = new Set(current)
      if (next.has(nodeId)) {
        next.delete(nodeId)
        setLastExpandedId(nodeId)
      } else {
        next.add(nodeId)
        setLastExpandedId(null)
      }
      return next
    })
  }, [])

  useWasdPan(flowWrapperRef, extentRef)
  const startTask = useCallback(
    async (task: TaskStartInput) => {
      const resp = await apiFetchResponse(
        `${API}/projects/${projectId}/board-tasks/${task.taskId}/start`,
        { method: "POST" },
      )
      if (!resp.ok) {
        const body = await resp.json().catch(() => ({ detail: "发起任务失败" }))
        toast.error(body.detail ?? "发起任务失败")
        return
      }
      const { session_id } = (await resp.json()) as { session_id: string }
      const params = new URLSearchParams({
        focus: "start",
        draft: buildTaskChatDraft(task),
      })
      window.location.href = `/p/${projectId}/chat/${session_id}?${params.toString()}`
    },
    [projectId],
  )
  const projectQuery = useQuery({
    queryKey: ["agent-board", "project", projectId],
    queryFn: () => fetchJson<ProjectMeta | null>(`${API}/projects/${projectId}`, null),
  })
  const tasksQuery = useQuery({
    queryKey: queryKeys.agentBoard.boardTasks(projectId),
    queryFn: () => fetchJson<TreeTask[]>(`${API}/projects/${projectId}/board-tasks`, []),
  })
  const sessionsQuery = useQuery({
    queryKey: queryKeys.agentBoard.projectSessions(projectId),
    queryFn: () => fetchJson<TreeSession[]>(`${API}/projects/${projectId}/sessions`, []),
  })

  const { nodes, edges } = useMemo(
    () =>
      buildGraph(
        projectQuery.data ?? null,
        [...(tasksQuery.data ?? [])].sort((a, b) => a.id - b.id),
        sessionsQuery.data ?? [],
        currentUserId,
        startTask,
        openCreateTask,
        collapsedIds,
        toggleCollapse,
        lastExpandedId,
      ),
    [
      projectQuery.data,
      tasksQuery.data,
      sessionsQuery.data,
      currentUserId,
      startTask,
      openCreateTask,
      collapsedIds,
      toggleCollapse,
      lastExpandedId,
    ],
  )

  const translateExtent = useMemo<[[number, number], [number, number]]>(() => {
    if (nodes.length === 0) {
      return [
        [Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY],
        [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY],
      ]
    }
    const b = nodesBounds(nodes)
    const margin = 120
    return [
      [b.x - margin, b.y - margin],
      [b.x + b.width + margin, b.y + b.height + margin],
    ]
  }, [nodes])
  extentRef.current = translateExtent

  useEffect(() => {
    if (didFitRef.current || nodes.length <= 1) return
    const container = flowWrapperRef.current
    if (!container) return
    const { width } = container.getBoundingClientRect()
    if (width <= 0) return
    const bounds = nodesBounds(nodes)
    const pad = 40
    const zoom = Math.max(0.3, Math.min(1, (width - pad * 2) / Math.max(bounds.width, 1)))
    setViewport({ x: pad - bounds.x * zoom, y: pad - bounds.y * zoom, zoom })
    didFitRef.current = true
  }, [nodes, setViewport])

  useEffect(() => {
    if (animOn || nodes.length <= 1) return
    const id = window.setTimeout(() => setAnimOn(true), 80)
    return () => window.clearTimeout(id)
  }, [animOn, nodes.length])

  useEffect(() => {
    if (!lastExpandedId) return
    const id = window.setTimeout(() => setLastExpandedId(null), 360)
    return () => window.clearTimeout(id)
  }, [lastExpandedId])

  const onNodeClick = (_: unknown, node: Node) => {
    const data = node.data as Record<string, unknown>
    if (data.kind === "session" && typeof data.sessionId === "string") {
      if (data.isEliteDesign === true) {
        navigate(eliteDesignStudioPath(data.sessionId, projectId))
        return
      }
      navigate(`/p/${projectId}/chat/${data.sessionId}?right_panel=board`)
    } else if (data.kind === "task" && typeof data.taskId === "number") {
      if (onTaskClick) onTaskClick(data.taskId)
      else setDialogTaskId(data.taskId)
    }
  }

  return (
    <div
      className={`flex min-h-0 flex-col bg-background ${
        embedded ? "h-full min-w-0 flex-1" : "h-screen"
      }`}
    >
      {embedded ? null : (
        <header className="flex shrink-0 items-center gap-3 border-b border-border px-4 py-2.5">
          <Button
            type="button"
            onClick={() => navigate(`/p/${projectId}/chat`)}
            className="rounded-[8px] border border-border px-2.5 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            返回项目
          </Button>
          <div className="min-w-0">
            <div className="truncate text-sm font-semibold text-foreground">
              任务派生树 · {projectQuery.data?.name ?? "项目"}
            </div>
            <div className="text-[11px] text-muted-foreground">
              会话与看板任务的派生关系，从左往右展开 · WASD 移动画板
            </div>
          </div>
        </header>
      )}
      <div ref={flowWrapperRef} className={`tree-flow min-h-0 flex-1${animOn ? " tree-flow-anim" : ""}`}>
        <style>{".tree-flow .react-flow__node:hover { z-index: 1000 !important; } .tree-flow .react-flow__node { overflow: visible !important; }"}</style>
        <style>{`
          @keyframes tree-group-emerge {
            from { opacity: 0; transform: translate(var(--dx, 0), var(--dy, 0)) scale(0.35); }
            to   { opacity: 1; transform: translate(0, 0) scale(1); }
          }
          .tree-flow .react-flow__node.tree-node-appearing > * {
            animation: tree-group-emerge 0.32s cubic-bezier(0.22, 0.9, 0.3, 1) both;
            transform-origin: left center;
          }
          .tree-flow-anim .react-flow__node:not(.tree-node-appearing) {
            transition: transform 0.28s ease-out;
          }
        `}</style>
        <ReactFlow
          nodes={nodes}
          edges={edges}
          nodeTypes={nodeTypes}
          onNodeClick={onNodeClick}
          minZoom={0.2}
          translateExtent={translateExtent}
          nodesDraggable={false}
          proOptions={{ hideAttribution: true }}
        >
          <Background />
          <Controls showInteractive={false} />
        </ReactFlow>
      </div>
      {((!onTaskClick && dialogTaskId != null) || createTaskOpen) ? (
        <AgentBoardPanel
          projectId={projectId}
          project={null}
          variant="compact"
          externalDialogTaskId={dialogTaskId}
          externalCreate={createTaskOpen}
          externalCreateOriginSessionId={createTaskOrigin}
          onExternalDialogClose={() => { setDialogTaskId(null); setCreateTaskOpen(false); setCreateTaskOrigin(null) }}
        />
      ) : null}
    </div>
  )
}

export function TaskTreePage() {
  const [, params] = useRoute("/p/:projectId/tasks")
  const projectId = params?.projectId
  if (!projectId) return null
  return (
    <div className="h-full min-h-0">
      <ReactFlowProvider>
        <TaskTreeInner projectId={projectId} />
      </ReactFlowProvider>
    </div>
  )
}

export function TaskTreeView({
  projectId,
  onTaskClick,
}: {
  projectId: string
  onTaskClick?: (taskId: number) => void
}) {
  return (
    <ReactFlowProvider>
      <TaskTreeInner projectId={projectId} embedded onTaskClick={onTaskClick} />
    </ReactFlowProvider>
  )
}
