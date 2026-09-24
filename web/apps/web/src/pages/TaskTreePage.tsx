import { apiFetchResponse, useAuthStore } from "@/agent"
import { AgentBoardPanel } from "@/components/agent-board/AgentBoardPanel"
import Dagre from "@dagrejs/dagre"
import { useQuery } from "@tanstack/react-query"
import {
  Background,
  Controls,
  type Edge,
  Handle,
  type Node,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
} from "@xyflow/react"
import "@xyflow/react/dist/style.css"
import { ArrowUpRight, Bot, Kanban, ListPlus, Loader2, MessageSquare, Minus, Plus, User } from "lucide-react"
import { eliteDesignStudioPath, isEliteDesignSession } from "@/lib/design-sessions"
import type { CSSProperties } from "react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useLocation, useRoute } from "wouter"
import { queryKeys } from "@/lib/query-keys"

const API = "/api/agent-board"

type TaskStatus = "todo" | "running" | "review" | "done" | "archive"

interface TreeTask {
  id: number
  title: string
  description: string
  status: TaskStatus
  assignee_type: "user" | "agent"
  assignee_name: string
  assignee_display_name?: string | null
  assignee_user_id: string | null
  session_id: string | null
  origin_session_id: string | null
  origin_owner_user_id: string | null
}

interface TreeSession {
  session_id: string
  label: string
  session_type: string
  solution_id?: string
  is_headless?: boolean
  board_task_id?: number | null
  owner_user_id?: string | null
  owner_username?: string | null
  owner_display_name?: string | null
}

interface ProjectMeta {
  id: number
  name: string
}

const STATUS_LABEL: Record<TaskStatus, string> = {
  todo: "待办",
  running: "进行中",
  review: "待确认",
  done: "已完成",
  archive: "已归档",
}

const STATUS_CLASS: Record<TaskStatus, string> = {
  todo: "bg-muted text-foreground",
  running: "bg-muted text-foreground",
  review: "bg-[hsl(var(--swf-warning-soft))] text-[hsl(var(--swf-warning))]",
  done: "bg-[hsl(var(--swf-success-soft))] text-[hsl(var(--swf-success))]",
  archive: "bg-muted text-muted-foreground",
}

// ── node dimensions (used by dagre + render) ──────────────────────────────
const DIM = {
  root: { w: 150, h: 88 },
  session: { w: 220, h: 66 },
  task: { w: 240, h: 88 },
}

async function fetchJson<T>(url: string, fallback: T): Promise<T> {
  const resp = await apiFetchResponse(url)
  if (!resp.ok) return fallback
  return (await resp.json()) as T
}

function buildTaskChatDraft(task: { taskId: number; title: string; description: string }): string {
  const lines = [`请处理看板任务 #${task.taskId}：${task.title.trim()}`]
  const description = task.description.trim()
  if (description) {
    lines.push("", "任务内容：", description)
  }
  return lines.join("\n")
}

// ── custom nodes ──────────────────────────────────────────────────────────

// 连线端点：左侧（入边）隐藏黑点；右侧（出边）当有后代时做成圆形折叠控件。
interface CollapseData {
  hasChildren?: boolean
  collapsed?: boolean
  onToggleCollapse?: () => void
  onCreateTask?: () => void
}

function NodeCreateButton({ onCreateTask }: { onCreateTask?: () => void }) {
  if (!onCreateTask) return null
  return <button type="button" title="新建任务" onClick={(e) => { e.stopPropagation(); onCreateTask() }} className="group absolute -right-[124px] top-1/2 z-[100] flex -translate-y-1/2 items-center opacity-0 transition-opacity hover:opacity-100 [div:hover>&]:opacity-100"><span className="h-px w-4 bg-border" /><span className="inline-flex h-9 items-center gap-1.5 whitespace-nowrap rounded-lg border border-border bg-background px-3 text-xs font-medium text-foreground shadow-md hover:bg-muted"><ListPlus size={16} />新建任务</span></button>
}

function NodeHandles({ hasChildren, collapsed, onToggleCollapse }: CollapseData) {
  return (
    <>
      <Handle
        type="target"
        position={Position.Left}
        className="!h-1.5 !w-1.5 !min-w-0 !border-0 !bg-transparent"
      />
      {hasChildren ? (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation()
            onToggleCollapse?.()
          }}
          className="absolute right-0 top-1/2 z-10 grid h-5 w-5 -translate-y-1/2 translate-x-1/2 place-items-center rounded-full border border-border bg-[hsl(var(--background))] text-foreground transition hover:bg-muted"
          title={collapsed ? "展开后续节点" : "收起后续节点"}
        >
          {collapsed ? <Plus size={12} /> : <Minus size={12} />}
        </button>
      ) : null}
      <Handle
        type="source"
        position={Position.Right}
        className="!h-1.5 !w-1.5 !min-w-0 !border-0 !bg-transparent"
      />
    </>
  )
}

function RootNode({ data }: { data: { label: string } & CollapseData }) {
  return (
    <div
      className="relative z-30 flex h-full items-center justify-center overflow-visible rounded-[12px] border border-border bg-muted px-4 text-center text-base font-semibold text-foreground"
      style={{ width: DIM.root.w, height: DIM.root.h }}
    >
      <span className="line-clamp-3">{data.label}</span>
      <NodeCreateButton onCreateTask={data.onCreateTask} />
      <NodeHandles
        hasChildren={data.hasChildren}
        collapsed={data.collapsed}
        onToggleCollapse={data.onToggleCollapse}
      />
    </div>
  )
}

// 对话节点：柔和的"气泡"观感——圆角、muted 底、左侧圆形头像图标，明显区别于看板卡。
function SessionNode({
  data,
}: {
  data: {
    title: string
    owner?: string | null
    boardTaskId?: number | null
    onCreateTask?: () => void
  } & CollapseData
}) {
  return (
    <div
      className="relative z-30 flex h-full items-center gap-2.5 overflow-visible rounded-[16px] border border-[hsl(var(--border))] bg-[hsl(var(--muted))]/50 px-3"
      style={{ width: DIM.session.w, height: DIM.session.h }}
    >
      <span className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-[hsl(var(--background))] text-[hsl(var(--muted-foreground))]">
        <MessageSquare size={16} />
      </span>
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="truncate text-[12.5px] font-medium text-[hsl(var(--foreground))]">
          {data.title}
        </span>
        <span className="inline-flex items-center gap-1 text-[10px] text-[hsl(var(--muted-foreground))]">
          <User size={10} />
          {data.owner || "对话"}
        </span>
      </div>
      <NodeCreateButton onCreateTask={data.onCreateTask} />
      <NodeHandles
        hasChildren={data.hasChildren}
        collapsed={data.collapsed}
        onToggleCollapse={data.onToggleCollapse}
      />
    </div>
  )
}

// 看板节点：硬朗的卡片——左侧蓝色强调条 + 状态 pill，明显区别于对话气泡。
// 智能体执行会话（headless）直接嵌进卡片底部，不再单独成节点。
function TaskNode({
  data,
}: {
  data: {
    taskId: number
    title: string
    description: string
    status: TaskStatus
    assigneeType: "user" | "agent"
    assigneeName: string
    agentSessionId?: string | null
    cardHeight?: number
    isMine?: boolean
    isReviewer?: boolean
    canStart?: boolean
    onStart?: (task: { taskId: number; title: string; description: string }) => void | Promise<void>
  } & CollapseData
}) {
  const [starting, setStarting] = useState(false)
  // 需要我处理时整卡高亮：我的任务且待办→「我的待办」；我派发且待确认→「待我确认」。
  const isMyTodo = Boolean(data.isMine) && data.status === "todo"
  const isMyReview = Boolean(data.isReviewer) && data.status === "review"
  const highlight = isMyTodo || isMyReview
  return (
    <div
      className="relative h-full"
      style={{ width: DIM.task.w, height: data.cardHeight ?? DIM.task.h }}
    >
      <div
        className={`flex h-full flex-col overflow-hidden rounded-[8px] border ${
          highlight
            ? "border-border bg-muted ring-1 ring-border"
            : data.agentSessionId
              ? "border-border bg-muted"
              : "border-[hsl(var(--border))] bg-[hsl(var(--card))]"
        }`}
      >
        <div className="flex flex-1 flex-col justify-between px-3 py-2.5">
        <div className="flex items-start gap-2">
          <Kanban size={14} className="mt-0.5 shrink-0 text-foreground" />
          <span className="line-clamp-2 flex-1 text-[12.5px] font-semibold leading-5 text-[hsl(var(--foreground))]">
            {data.title}
          </span>
          <span className="shrink-0 font-mono text-[10px] text-[hsl(var(--muted-foreground))]">
            #{data.taskId}
          </span>
        </div>
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex min-w-0 items-center gap-1 text-[10.5px] text-[hsl(var(--muted-foreground))]">
            {data.assigneeType === "agent" ? (
              <Bot size={12} className="shrink-0" />
            ) : (
              <User size={12} className="shrink-0" />
            )}
            <span className="max-w-[110px] truncate">
              {data.assigneeType === "agent"
                ? data.assigneeName && data.assigneeName !== "default"
                  ? data.assigneeName
                  : "agent"
                : data.assigneeName || "未分配"}
            </span>
          </span>
          <span className="flex shrink-0 items-center gap-1">
            <span
              className={`rounded-full px-2 py-0.5 text-[9.5px] font-semibold ${
                highlight ? "bg-primary text-primary-foreground" : STATUS_CLASS[data.status]
              }`}
            >
              {isMyTodo ? "我的待办" : isMyReview ? "待我确认" : STATUS_LABEL[data.status]}
            </span>
            {data.canStart ? (
              <button
                type="button"
                disabled={starting}
                onClick={(event) => {
                  event.stopPropagation()
                  setStarting(true)
                  void Promise.resolve(
                    data.onStart?.({
                      taskId: data.taskId,
                      title: data.title,
                      description: data.description,
                    }),
                  ).finally(() => setStarting(false))
                }}
                className="inline-flex items-center gap-1 rounded-[6px] border border-border bg-muted px-2 py-0.5 text-[9.5px] font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50"
                title="这个任务指派给了你，点击发起会话开始处理"
              >
                {starting ? (
                  <Loader2 size={10} className="animate-spin" />
                ) : (
                  <ArrowUpRight size={10} />
                )}
                <span>{starting ? "启动中" : "开始"}</span>
              </button>
            ) : null}
          </span>
        </div>
      </div>
      </div>
      <NodeHandles
        hasChildren={data.hasChildren}
        collapsed={data.collapsed}
        onToggleCollapse={data.onToggleCollapse}
      />
    </div>
  )
}

const nodeTypes = { root: RootNode, session: SessionNode, task: TaskNode }

// ── graph building + layout ────────────────────────────────────────────────

function buildGraph(
  project: ProjectMeta | null,
  tasks: TreeTask[],
  sessions: TreeSession[],
  currentUserId: string | null | undefined,
  onStartTask: (task: { taskId: number; title: string; description: string }) => void | Promise<void>,
  onCreateTask: (originSessionId: string | null) => void,
  collapsedIds: Set<string>,
  onToggleCollapse: (nodeId: string) => void,
  lastExpandedId: string | null,
): { nodes: Node[]; edges: Edge[] } {
  const nodes: Node[] = []
  const edges: Edge[] = []
  const sessionById = new Map(sessions.map((s) => [s.session_id, s]))

  // 智能体（headless）执行会话嵌进它所属的任务卡，不单独成节点。
  // 建立 agentSessionId → 所属 taskId 映射；这些会话派生的子任务改从任务卡连出。
  const embeddedAgentSessionToTask = new Map<string, number>()
  for (const t of tasks) {
    if (!t.session_id) continue
    const bound = sessionById.get(t.session_id)
    if (bound?.is_headless) embeddedAgentSessionToTask.set(t.session_id, t.id)
  }

  // 被任务绑定为执行会话的（人的）会话，其入边来自任务，不挂根。
  const taskBoundSessions = new Set(
    tasks.map((t) => t.session_id).filter((sid): sid is string => Boolean(sid)),
  )

  const ROOT = "root"
  nodes.push({
    id: ROOT,
    type: "root",
    position: { x: 0, y: 0 },
    data: { label: project?.name ?? "项目", onCreateTask: () => onCreateTask(null) },
  })

  for (const s of sessions) {
    if (embeddedAgentSessionToTask.has(s.session_id)) continue // 嵌进任务卡，跳过
    nodes.push({
      id: `s:${s.session_id}`,
      type: "session",
      position: { x: 0, y: 0 },
      data: {
        kind: "session",
        sessionId: s.session_id,
        isEliteDesign: isEliteDesignSession(s),
        title: s.label?.trim() || "对话",
        owner: s.owner_display_name?.trim() || s.owner_username,
        boardTaskId: s.board_task_id ?? null,
        // 只有自己的对话能挂新任务：服务端要求 origin 会话属于调用者，别人的
        // 对话上给了按钮，点下去只会拿到一个 403。
        onCreateTask:
          currentUserId && s.owner_user_id === currentUserId
            ? () => onCreateTask(s.session_id)
            : undefined,
      },
    })
    if (!taskBoundSessions.has(s.session_id)) {
      edges.push({ id: `e:root-${s.session_id}`, source: ROOT, target: `s:${s.session_id}` })
    }
  }

  // origin 会话解析成边的源节点；若 origin 是被嵌入的 agent 会话，则源改为其所属任务卡。
  const originSource = (originSid: string | null): string => {
    if (!originSid) return ROOT
    const ownerTask = embeddedAgentSessionToTask.get(originSid)
    if (ownerTask != null) return `t:${ownerTask}`
    if (sessionById.has(originSid)) return `s:${originSid}`
    return ROOT
  }

  for (const t of tasks) {
    const bound = t.session_id ? sessionById.get(t.session_id) : null
    const isAgentExec = Boolean(bound?.is_headless)
    const agentSessionId = isAgentExec ? t.session_id : null
    const humanSessionId = t.session_id && !isAgentExec ? t.session_id : null
    const isMine = Boolean(currentUserId) && t.assignee_user_id === currentUserId
    const isReviewer = Boolean(currentUserId) && t.origin_owner_user_id === currentUserId
    const canStart = isMine && t.status === "todo" && !t.session_id
    nodes.push({
      id: `t:${t.id}`,
      type: "task",
      position: { x: 0, y: 0 },
      data: {
        kind: "task",
        taskId: t.id,
        title: t.title,
        description: t.description,
        status: t.status,
        assigneeType: t.assignee_type,
        assigneeName:
          (t.assignee_type === "user" && t.assignee_display_name?.trim()) ||
          t.assignee_name,
        sessionId: humanSessionId,
        agentSessionId,
        isMine,
        isReviewer,
        canStart,
        onStart: onStartTask,
      },
    })
    edges.push({
      id: `e:in-${t.id}`,
      source: originSource(t.origin_session_id),
      target: `t:${t.id}`,
    })
    // 只有"人的"执行会话才单独连出一个会话节点
    if (humanSessionId && sessionById.has(humanSessionId)) {
      edges.push({
        id: `e:t${t.id}-${humanSessionId}`,
        source: `t:${t.id}`,
        target: `s:${humanSessionId}`,
      })
    }
  }

  // 折叠：某节点收起时，隐藏它后面（后代）所有节点与相关边；节点上标注
  // hasChildren/collapsed 供右侧圆形控件显示与切换。
  const childMap = new Map<string, string[]>()
  for (const e of edges) {
    const kids = childMap.get(e.source)
    if (kids) kids.push(e.target)
    else childMap.set(e.source, [e.target])
  }
  const hidden = new Set<string>()
  const stack: string[] = []
  for (const id of collapsedIds) {
    for (const kid of childMap.get(id) ?? []) stack.push(kid)
  }
  while (stack.length) {
    const id = stack.pop()!
    if (hidden.has(id)) continue
    hidden.add(id)
    for (const kid of childMap.get(id) ?? []) stack.push(kid)
  }
  for (const n of nodes) {
    const hasChildren = (childMap.get(n.id)?.length ?? 0) > 0
    n.data = {
      ...(n.data as Record<string, unknown>),
      hasChildren,
      collapsed: collapsedIds.has(n.id),
      onToggleCollapse: () => onToggleCollapse(n.id),
    }
  }
  const visibleNodes = nodes.filter((n) => !hidden.has(n.id))
  const visibleEdges = edges.filter((e) => !hidden.has(e.source) && !hidden.has(e.target))
  const result = layout(visibleNodes, visibleEdges)

  // 整体入场：展开某节点时，其可见后代作为一组，从该节点右侧连接点整体放大铺开。
  // 每个后代内容层的起点(--dx/--dy)都指向同一个连接点，故所有节点从同一点长出。
  if (lastExpandedId) {
    const appearing = new Set<string>()
    const st = [...(childMap.get(lastExpandedId) ?? [])]
    while (st.length) {
      const id = st.pop()!
      if (appearing.has(id) || hidden.has(id)) continue
      appearing.add(id)
      for (const kid of childMap.get(id) ?? []) st.push(kid)
    }
    const dimOf = (n: Node) => DIM[(n.type ?? "session") as keyof typeof DIM] ?? DIM.session
    const heightOf = (n: Node) => {
      const custom = (n.data as { cardHeight?: number }).cardHeight
      return typeof custom === "number" ? custom : dimOf(n).h
    }
    const origin = result.nodes.find((n) => n.id === lastExpandedId)
    if (origin && appearing.size) {
      const ox = origin.position.x + dimOf(origin).w
      const oy = origin.position.y + heightOf(origin) / 2
      for (const n of result.nodes) {
        if (!appearing.has(n.id)) continue
        const dx = ox - n.position.x
        const dy = oy - n.position.y - heightOf(n) / 2
        n.className = "tree-node-appearing"
        n.style = {
          ...(n.style ?? {}),
          "--dx": `${dx}px`,
          "--dy": `${dy}px`,
        } as CSSProperties
      }
    }
  }
  return result
}

function layout(nodes: Node[], edges: Edge[]): { nodes: Node[]; edges: Edge[] } {
  const g = new Dagre.graphlib.Graph().setDefaultEdgeLabel(() => ({}))
  // align: "UL" 让每一层节点靠上对齐、只向下展开（不居中）
  g.setGraph({ rankdir: "LR", align: "UL", nodesep: 12, ranksep: 60, marginx: 24, marginy: 24 })
  const heightOf = (n: Node): number => {
    const dim = DIM[(n.type ?? "session") as keyof typeof DIM] ?? DIM.session
    const custom = (n.data as { cardHeight?: number }).cardHeight
    return typeof custom === "number" ? custom : dim.h
  }
  for (const n of nodes) {
    const dim = DIM[(n.type ?? "session") as keyof typeof DIM] ?? DIM.session
    g.setNode(n.id, { width: dim.w, height: heightOf(n) })
  }
  for (const e of edges) g.setEdge(e.source, e.target)
  Dagre.layout(g)
  const laidOut = nodes.map((n) => {
    const p = g.node(n.id)
    const dim = DIM[(n.type ?? "session") as keyof typeof DIM] ?? DIM.session
    return {
      ...n,
      position: { x: p.x - dim.w / 2, y: p.y - heightOf(n) / 2 },
      sourcePosition: Position.Right,
      targetPosition: Position.Left,
    }
  })
  // dagre 的同层排序启发式会打乱任务上下顺序。这里强制让「同一父节点下的兄弟
  // 任务」按 taskId 升序自上而下排列——连同各自的子树（执行会话及其后代）整体
  // 平移，保证卡片和它的会话始终对齐。会话本身不参与排序。
  const nodeById = new Map(laidOut.map((n) => [n.id, n]))
  const childMap = new Map<string, string[]>()
  const parentOf = new Map<string, string>()
  for (const e of edges) {
    const kids = childMap.get(e.source)
    if (kids) kids.push(e.target)
    else childMap.set(e.source, [e.target])
    parentOf.set(e.target, e.source)
  }
  const subtreeIds = (rootId: string): string[] => {
    const out: string[] = []
    const stack = [rootId]
    while (stack.length) {
      const id = stack.pop()!
      out.push(id)
      for (const kid of childMap.get(id) ?? []) stack.push(kid)
    }
    return out
  }
  // 按父节点分组的兄弟任务
  const siblingGroups = new Map<string, (typeof laidOut)[number][]>()
  for (const n of laidOut) {
    if (n.type !== "task") continue
    const key = parentOf.get(n.id) ?? "__root__"
    const bucket = siblingGroups.get(key)
    if (bucket) bucket.push(n)
    else siblingGroups.set(key, [n])
  }
  // 各节点到根的深度：兄弟组必须自底向上重排，否则父组测量子树 band 时，子树
  // 自己那一组还没重排，band 与子树最终范围对不上，导致下一个兄弟子树重叠一两张卡。
  const depthOf = new Map<string, number>()
  const dq: [string, number][] = [["root", 0]]
  while (dq.length) {
    const [id, d] = dq.shift()!
    if (depthOf.has(id)) continue
    depthOf.set(id, d)
    for (const kid of childMap.get(id) ?? []) dq.push([kid, d + 1])
  }
  const orderedGroups = [...siblingGroups.entries()].sort(
    (a, b) => (depthOf.get(b[0]) ?? 0) - (depthOf.get(a[0]) ?? 0),
  )
  for (const [, group] of orderedGroups) {
    if (group.length < 2) continue
    // 每个兄弟任务的子树占用的纵向区间（band）
    const bands = group.map((task) => {
      const ids = subtreeIds(task.id)
      const nodes = ids.map((id) => nodeById.get(id)).filter((n): n is (typeof laidOut)[number] => !!n)
      const top = Math.min(...nodes.map((n) => n.position.y))
      const bottom = Math.max(...nodes.map((n) => n.position.y + heightOf(n)))
      return { task, ids, top, height: bottom - top }
    })
    // 起点用当前最靠上的 band，按 id 顺序依次紧挨着往下码放
    const start = Math.min(...bands.map((b) => b.top))
    const gap = 12
    let cursor = start
    for (const band of [...bands].sort(
      (a, b) => (a.task.data as { taskId: number }).taskId - (b.task.data as { taskId: number }).taskId,
    )) {
      const delta = cursor - band.top
      if (delta !== 0) {
        for (const id of band.ids) {
          const node = nodeById.get(id)
          if (node) node.position.y += delta
        }
      }
      cursor += band.height + gap
    }
  }
  const styledEdges = edges.map((e) => ({
    ...e,
    type: "smoothstep",
    animated: false,
    style: { stroke: "hsl(var(--border))", strokeWidth: 1.5 },
  }))
  return { nodes: laidOut, edges: styledEdges }
}

// 把平移后的视口原点(x,y)钳制在允许范围内：让 extent（图内容+留白）始终不完全
// 移出视口。extent 为流坐标包围盒；rect 为容器像素尺寸。与 ReactFlow 的
// translateExtent 语义一致：screen = origin + flow * zoom。
function clampPan(
  x: number,
  y: number,
  zoom: number,
  extent: [[number, number], [number, number]],
  rect: { width: number; height: number } | undefined,
): { x: number; y: number } {
  if (!rect) return { x, y }
  const [[x0, y0], [x1, y1]] = extent
  if (!Number.isFinite(x0) || !Number.isFinite(x1)) return { x, y }
  // vp.x ∈ [width - x1*zoom, -x0*zoom]；内容比视口小时区间会翻转，取两端夹住即可。
  const clamp1d = (v: number, lo: number, hi: number) =>
    Math.min(Math.max(v, Math.min(lo, hi)), Math.max(lo, hi))
  return {
    x: clamp1d(x, rect.width - x1 * zoom, -x0 * zoom),
    y: clamp1d(y, rect.height - y1 * zoom, -y0 * zoom),
  }
}

function nodesBounds(nodes: Node[]): { x: number; y: number; width: number; height: number } {
  let minX = Number.POSITIVE_INFINITY
  let minY = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY
  for (const n of nodes) {
    const dim = DIM[(n.type ?? "session") as keyof typeof DIM] ?? DIM.session
    const h = (n.data as { cardHeight?: number }).cardHeight ?? dim.h
    minX = Math.min(minX, n.position.x)
    minY = Math.min(minY, n.position.y)
    maxX = Math.max(maxX, n.position.x + dim.w)
    maxY = Math.max(maxY, n.position.y + h)
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY }
}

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
  const { setViewport, getViewport } = useReactFlow()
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

  // WASD 平移画板：W 整体上移、S 下移、A 左移、D 右移（Shift 加速）。
  // rAF 逐帧平移，按住可持续平滑移动；输入框内不拦截。
  useEffect(() => {
    const pressed = new Set<string>()
    let shift = false
    let raf = 0
    const isEditable = (t: HTMLElement | null) =>
      !!t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)
    const tick = () => {
      if (pressed.size === 0) {
        raf = 0
        return
      }
      const speed = shift ? 20 : 10
      let dx = 0
      let dy = 0
      if (pressed.has("w")) dy -= speed
      if (pressed.has("s")) dy += speed
      if (pressed.has("a")) dx -= speed
      if (pressed.has("d")) dx += speed
      const vp = getViewport()
      const rect = flowWrapperRef.current?.getBoundingClientRect()
      const next = clampPan(vp.x + dx, vp.y + dy, vp.zoom, extentRef.current, rect)
      setViewport({ ...vp, x: next.x, y: next.y })
      raf = requestAnimationFrame(tick)
    }
    const onDown = (event: KeyboardEvent) => {
      if (isEditable(event.target as HTMLElement | null)) return
      const key = event.key.toLowerCase()
      if (key !== "w" && key !== "a" && key !== "s" && key !== "d") return
      event.preventDefault()
      shift = event.shiftKey
      pressed.add(key)
      if (!raf) raf = requestAnimationFrame(tick)
    }
    const onUp = (event: KeyboardEvent) => {
      pressed.delete(event.key.toLowerCase())
      shift = event.shiftKey
    }
    const onBlur = () => pressed.clear()
    window.addEventListener("keydown", onDown)
    window.addEventListener("keyup", onUp)
    window.addEventListener("blur", onBlur)
    return () => {
      window.removeEventListener("keydown", onDown)
      window.removeEventListener("keyup", onUp)
      window.removeEventListener("blur", onBlur)
      if (raf) cancelAnimationFrame(raf)
    }
  }, [getViewport, setViewport])
  // 发起任务：整页跳转到新会话（等于触发一次刷新），状态从服务端重新拉。
  const startTask = useCallback(
    async (task: { taskId: number; title: string; description: string }) => {
      const resp = await apiFetchResponse(
        `${API}/projects/${projectId}/board-tasks/${task.taskId}/start`,
        { method: "POST" },
      )
      if (!resp.ok) {
        const body = await resp.json().catch(() => ({ detail: "发起任务失败" }))
        window.alert(body.detail ?? "发起任务失败")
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
      className={`flex min-h-0 flex-col bg-[hsl(var(--background))] ${
        embedded ? "h-full min-w-0 flex-1" : "h-screen"
      }`}
    >
      {embedded ? null : (
        <header className="flex shrink-0 items-center gap-3 border-b border-[hsl(var(--border))] px-4 py-2.5">
          <button
            type="button"
            onClick={() => navigate(`/p/${projectId}/chat`)}
            className="rounded-[8px] border border-[hsl(var(--border))] px-2.5 py-1 text-xs text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
          >
            返回项目
          </button>
          <div className="min-w-0">
            <div className="truncate text-sm font-semibold text-[hsl(var(--foreground))]">
              任务派生树 · {projectQuery.data?.name ?? "项目"}
            </div>
            <div className="text-[11px] text-[hsl(var(--muted-foreground))]">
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
