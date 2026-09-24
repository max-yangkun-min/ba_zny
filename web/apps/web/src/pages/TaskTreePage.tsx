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

// ── page ────────────────────────────────────────────────────────────────────

function TaskTreeInner({
  projectId,
  embedded = false,
  onTaskClick,
}: {
  projectId: string
  embedded?: boolean
  // 提供时，点任务节点回调（由外层统一弹详情浮层）；否则用内部弹层。
  onTaskClick?: (taskId: number) => void
}) {
  const [, navigate] = useLocation()
  const flowWrapperRef = useRef<HTMLDivElement>(null)
  const didFitRef = useRef(false)
  // 当前允许平移的范围（图内容包围盒 + 留白），供 WASD 钳制与鼠标拖拽共用。
  const extentRef = useRef<[[number, number], [number, number]]>([
    [Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY],
    [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY],
  ])
  const { setViewport } = useReactFlow()
  const currentUserId = useAuthStore((s) => s.user?.id)
  const [dialogTaskId, setDialogTaskId] = useState<number | null>(null)
  const [createTaskOpen, setCreateTaskOpen] = useState(false)
  // 从对话节点点「新建任务」时带上那次对话：新任务要挂在它下面，而不是项目根。
  const [createTaskOrigin, setCreateTaskOrigin] = useState<string | null>(null)
  const openCreateTask = useCallback((originSessionId: string | null) => {
    setCreateTaskOrigin(originSessionId)
    setCreateTaskOpen(true)
  }, [])
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() => new Set())
  // 首帧后再开启节点位移过渡，避免初次加载时节点从 (0,0) 飞入。
  const [animOn, setAnimOn] = useState(false)
  // 最近一次「展开」的节点：其后代作为一个整体从该节点连接点长出来。
  const [lastExpandedId, setLastExpandedId] = useState<string | null>(null)
  const toggleCollapse = useCallback((nodeId: string) => {
    setCollapsedIds((current) => {
      const next = new Set(current)
      if (next.has(nodeId)) {
        next.delete(nodeId)
        setLastExpandedId(nodeId) // 展开 → 触发整体入场
      } else {
        next.add(nodeId)
        setLastExpandedId(null) // 收起 → 不入场
      }
      return next
    })
  }, [])

  useWasdPan(flowWrapperRef, extentRef)
  // 发起任务：整页跳转到新会话（等于触发一次刷新），状态从服务端重新拉。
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
        // 按任务 id 升序进图：dagre 同层节点保持加入顺序，小 id 排在上方。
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

  // 平移边界：图内容包围盒外留 120px 缓冲，超出就不再让移动。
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

  // 首次加载：按内容宽度算合适缩放（封顶 1），并把内容左上角锚到视口左上，
  // 顶靠顶、根靠左；只做一次，不打断之后的拖动/缩放。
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

  // 首次布局完成后再开启位移过渡，之后折叠/展开时节点平滑滑动。
  useEffect(() => {
    if (animOn || nodes.length <= 1) return
    const id = window.setTimeout(() => setAnimOn(true), 80)
    return () => window.clearTimeout(id)
  }, [animOn, nodes.length])

  // 整体入场动画播完后清除标记，让这些节点恢复常规位移过渡。
  useEffect(() => {
    if (!lastExpandedId) return
    const id = window.setTimeout(() => setLastExpandedId(null), 360)
    return () => window.clearTimeout(id)
  }, [lastExpandedId])

  const onNodeClick = (_: unknown, node: Node) => {
    const data = node.data as Record<string, unknown>
    if (data.kind === "session" && typeof data.sessionId === "string") {
      // 专业设计会话有自己的工作台整页，不走项目聊天页。
      if (data.isEliteDesign === true) {
        navigate(eliteDesignStudioPath(data.sessionId, projectId))
        return
      }
      // 进会话默认展开右侧「任务进度」页签。
      navigate(`/p/${projectId}/chat/${data.sessionId}?right_panel=board`)
    } else if (data.kind === "task" && typeof data.taskId === "number") {
      // 点任务节点 → 弹出任务详情浮层（复用 AgentBoardPanel 的弹层）。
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
        {/*
          整体入场：展开某节点时，其后代作为一组从该节点的连接点长出来——每个后代内容层
          以 (--dx,--dy) 起步（都指向同一连接点），淡入 + 缩放 + 平移回到各自槽位，
          视觉上像整棵子树从一个点铺开。作用在节点内容(> *)上，不覆盖 RF 的定位 transform。
          折叠/展开时已存在节点用 transform 过渡平滑滑到新位置（仅布局变化时触发，安全）。
        */}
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

// 嵌入项目外壳的主区视图（左侧软件工厂边栏 + 主区树，无独立 header）。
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
