import { isEliteDesignSession } from "@/lib/design-sessions"
import Dagre from "@dagrejs/dagre"
import { type Edge, type Node, Position } from "@xyflow/react"
import type { CSSProperties } from "react"
import { DIM, type ProjectMeta, type TaskStartInput, type TreeSession, type TreeTask } from "./types"

// ── graph building + layout ────────────────────────────────────────────────

export function buildGraph(
  project: ProjectMeta | null,
  tasks: TreeTask[],
  sessions: TreeSession[],
  currentUserId: string | null | undefined,
  onStartTask: (task: TaskStartInput) => void | Promise<void>,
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
export function clampPan(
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

export function nodesBounds(nodes: Node[]): { x: number; y: number; width: number; height: number } {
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
