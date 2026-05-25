import {
  addEdge,
  type Connection,
  Controls,
  type Edge,
  MiniMap,
  type Node,
  ReactFlow,
  ReactFlowProvider,
  useEdgesState,
  useNodesState,
  useReactFlow,
} from "@xyflow/react"
import "@xyflow/react/dist/style.css"
import type { DragEvent } from "react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type { DagPayload, DslStep } from "@blade-hq/agent-kit/react"
import { nodeTypes, NODE_TYPE_LABELS, type DagNodeType } from "./nodes"
import { NodeToolbar } from "./NodeToolbar"
import { NodePropertyPanel } from "./NodePropertyPanel"

/** 收集 step 的所有出边目标 ID */
function collectTargets(step: DslStep): string[] {
  const targets: string[] = []
  if (step.next) targets.push(...step.next)
  if (step.branches) targets.push(...step.branches)
  if (step.true) targets.push(...step.true)
  if (step.false) targets.push(...step.false)
  if (step.body) targets.push(...step.body)
  return targets
}

/** 拓扑分层布局：根据依赖关系自动计算节点位置 */
function layoutPositions(steps: DslStep[]): Map<string, { x: number; y: number }> {
  const positions = new Map<string, { x: number; y: number }>()
  if (steps.length === 0) return positions

  // 计算每个节点的入度
  const inDegree = new Map<string, number>()
  for (const step of steps) inDegree.set(step.id, 0)
  for (const step of steps) {
    for (const t of collectTargets(step)) {
      inDegree.set(t, (inDegree.get(t) ?? 0) + 1)
    }
  }

  // BFS 分层
  const layers: string[][] = []
  const assigned = new Set<string>()
  let frontier = steps.filter((s) => (inDegree.get(s.id) ?? 0) === 0).map((s) => s.id)
  if (frontier.length === 0) frontier = [steps[0].id]

  const stepMap = new Map(steps.map((s) => [s.id, s]))
  while (frontier.length > 0) {
    layers.push(frontier)
    for (const id of frontier) assigned.add(id)
    const next = new Set<string>()
    for (const id of frontier) {
      const step = stepMap.get(id)
      if (!step) continue
      for (const t of collectTargets(step)) {
        if (!assigned.has(t)) next.add(t)
      }
    }
    frontier = [...next]
  }
  // 未被分层的孤立节点
  for (const step of steps) {
    if (!assigned.has(step.id)) {
      layers.push([step.id])
    }
  }

  const xGap = 180
  const yGap = 100
  for (let layer = 0; layer < layers.length; layer++) {
    const ids = layers[layer]
    const totalWidth = (ids.length - 1) * xGap
    const startX = -totalWidth / 2
    for (let col = 0; col < ids.length; col++) {
      positions.set(ids[col], { x: startX + col * xGap, y: layer * yGap })
    }
  }

  return positions
}

/** DSL steps → ReactFlow nodes + edges */
function dslToFlow(dag: DagPayload): { nodes: Node[]; edges: Edge[] } {
  const steps = dag.steps ?? []
  const positions = layoutPositions(steps)

  const nodes: Node[] = steps.map((step, index) => {
    const id = step.id ?? `node_${index + 1}`
    const nodeType = step.type ?? "task"
    const config: Record<string, unknown> = {}
    if (step.condition) config.condition = step.condition
    if (step.branches) config.branches = step.branches
    if (step.body) config.body = step.body
    const pos = positions.get(id) ?? { x: index * 180, y: 80 }
    return {
      id,
      type: nodeType in nodeTypes ? nodeType : "task",
      position: pos,
      data: { label: step.name ?? id, config },
    }
  })

  const edges: Edge[] = []
  let edgeIdx = 0
  for (const step of steps) {
    for (const target of step.next ?? []) {
      edges.push({ id: `e_${edgeIdx++}`, source: step.id, target, animated: false })
    }
    for (const target of step.branches ?? []) {
      edges.push({ id: `e_${edgeIdx++}`, source: step.id, target, animated: false })
    }
    if (step.type === "if") {
      for (const target of step.true ?? []) {
        edges.push({ id: `e_${edgeIdx++}`, source: step.id, target, sourceHandle: "true", label: "是", animated: false })
      }
      for (const target of step.false ?? []) {
        edges.push({ id: `e_${edgeIdx++}`, source: step.id, target, sourceHandle: "false", label: "否", animated: false })
      }
    }
    for (const target of step.body ?? []) {
      edges.push({ id: `e_${edgeIdx++}`, source: step.id, target, label: "循环体", animated: false })
    }
  }

  return { nodes, edges }
}

/** ReactFlow nodes + edges → DSL steps */
function flowToDsl(nodes: Node[], edges: Edge[]): DagPayload {
  const outEdges = new Map<string, Edge[]>()
  for (const edge of edges) {
    const list = outEdges.get(edge.source) ?? []
    list.push(edge)
    outEdges.set(edge.source, list)
  }

  const steps: DslStep[] = nodes.map((node) => {
    const data = node.data as Record<string, unknown> | undefined
    const config = (data?.config ?? {}) as Record<string, unknown>
    const type = node.type ?? "task"
    const outs = outEdges.get(node.id) ?? []

    const step: DslStep = {
      id: node.id,
      type,
      name: String(data?.label ?? node.id),
    }

    if (type === "if") {
      step.condition = String(config.condition ?? "")
      step.true = outs.filter((e) => e.sourceHandle === "true").map((e) => e.target)
      step.false = outs.filter((e) => e.sourceHandle === "false").map((e) => e.target)
    } else if (type === "while") {
      step.condition = String(config.condition ?? "")
      step.body = outs.filter((e) => String(e.label) === "循环体").map((e) => e.target)
      step.next = outs.filter((e) => String(e.label) !== "循环体").map((e) => e.target)
    } else if (type === "parallel") {
      step.branches = outs.map((e) => e.target)
    } else {
      step.next = outs.map((e) => e.target)
    }

    return step
  })

  return { steps, viewport: { x: 0, y: 0, zoom: 1 } }
}

interface SimpleDagFlowEditorProps {
  dag: DagPayload
  editable: boolean
  onChange: (dag: DagPayload) => void
}

function SimpleDagFlowEditorInner({ dag, editable, onChange }: SimpleDagFlowEditorProps) {
  const initial = useMemo(() => dslToFlow(dag), [dag])
  const [nodes, setNodes, onNodesChange] = useNodesState<Node>(initial.nodes)
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>(initial.edges)

  // dag prop 变化时同步更新内部 nodes/edges 状态（外部驱动，如 AI 写文件后同步）
  const prevDagJsonRef = useRef(JSON.stringify(dag.steps))
  const suppressOnChangeRef = useRef(false)
  useEffect(() => {
    const key = JSON.stringify(dag.steps)
    if (key === prevDagJsonRef.current) return
    prevDagJsonRef.current = key
    const next = dslToFlow(dag)
    suppressOnChangeRef.current = true
    setNodes(next.nodes)
    setEdges(next.edges)
    // 延迟解除抑制，让 onNodesChange 触发的 useEffect 跳过
    requestAnimationFrame(() => { suppressOnChangeRef.current = false })
  }, [dag, setNodes, setEdges])
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null)
  const skipFirstEmitRef = useRef(true)
  const reactFlowInstance = useReactFlow()

  const selectedNode = useMemo(
    () => (selectedNodeId ? nodes.find((n) => n.id === selectedNodeId) ?? null : null),
    [nodes, selectedNodeId],
  )

  useEffect(() => {
    if (!editable) return
    if (skipFirstEmitRef.current) {
      skipFirstEmitRef.current = false
      return
    }
    if (suppressOnChangeRef.current) return
    const dsl = flowToDsl(nodes, edges)
    prevDagJsonRef.current = JSON.stringify(dsl.steps)
    onChange(dsl)
  }, [editable, edges, nodes, onChange])

  const isConnectionValid = useCallback(
    (connection: Connection): string | null => {
      const sourceNode = nodes.find((n) => n.id === connection.source)
      const targetNode = nodes.find((n) => n.id === connection.target)
      if (!sourceNode || !targetNode) return "节点不存在"
      if (connection.source === connection.target) return "不能连接自身"

      const sourceType = sourceNode.type ?? "task"
      const targetType = targetNode.type ?? "task"
      const outEdges = edges.filter((e) => e.source === connection.source)
      const inEdges = edges.filter((e) => e.target === connection.target)

      // 出边限制
      const maxOut: Record<string, number> = { start: 1, end: 0, task: 1, parallel: 99, join: 1, if: 2, while: 1 }
      if (outEdges.length >= (maxOut[sourceType] ?? 1)) {
        if (sourceType === "end") return "结束节点不能有出边"
        return `${NODE_TYPE_LABELS[sourceType]}节点最多 ${maxOut[sourceType]} 条出边`
      }

      // 入边限制
      const maxIn: Record<string, number> = { start: 0, end: 99, task: 1, parallel: 1, join: 99, if: 1, while: 1 }
      if (inEdges.length >= (maxIn[targetType] ?? 1)) {
        if (targetType === "start") return "开始节点不能有入边"
        return `${NODE_TYPE_LABELS[targetType]}节点最多 ${maxIn[targetType]} 条入边`
      }

      return null
    },
    [nodes, edges],
  )

  const onConnect = useCallback(
    (connection: Connection) => {
      if (!editable) return
      const error = isConnectionValid(connection)
      if (error) {
        alert(error)
        return
      }
      const sourceNode = nodes.find((n) => n.id === connection.source)
      const label =
        sourceNode?.type === "if"
          ? connection.sourceHandle === "true"
            ? "是"
            : "否"
          : undefined
      setEdges((eds) =>
        addEdge({ ...connection, id: `edge_${Date.now()}`, label }, eds),
      )
    },
    [editable, nodes, setEdges, isConnectionValid],
  )

  const onNodeClick = useCallback((_: React.MouseEvent, node: Node) => {
    setSelectedNodeId(node.id)
  }, [])

  const onPaneClick = useCallback(() => {
    setSelectedNodeId(null)
  }, [])

  const onDragOver = useCallback((event: DragEvent) => {
    event.preventDefault()
    event.dataTransfer.dropEffect = "move"
  }, [])

  const onDrop = useCallback(
    (event: DragEvent) => {
      event.preventDefault()
      if (!editable) return
      const type = event.dataTransfer.getData("application/dagNodeType") as DagNodeType
      if (!type) return
      const position = reactFlowInstance.screenToFlowPosition({
        x: event.clientX,
        y: event.clientY,
      })
      const id = `${type}_${Date.now()}`
      const newNode: Node = {
        id,
        type,
        position,
        data: { label: NODE_TYPE_LABELS[type] ?? type, config: {} },
      }
      setNodes((nds) => [...nds, newNode])
      setSelectedNodeId(id)
    },
    [editable, reactFlowInstance, setNodes],
  )

  const removeSelectedAction = useCallback(() => {
    if (!editable) return
    const selectedIds = new Set(nodes.filter((n) => n.selected).map((n) => n.id))
    if (selectedIds.size === 0 && selectedNodeId) {
      selectedIds.add(selectedNodeId)
    }
    if (selectedIds.size === 0) return
    setNodes((nds) => nds.filter((n) => !selectedIds.has(n.id)))
    setEdges((eds) => eds.filter((e) => !selectedIds.has(e.source) && !selectedIds.has(e.target)))
    setSelectedNodeId(null)
  }, [editable, nodes, selectedNodeId, setNodes, setEdges])

  const handleNodeUpdate = useCallback(
    (id: string, data: Record<string, unknown>) => {
      setNodes((nds) => nds.map((n) => (n.id === id ? { ...n, data } : n)))
    },
    [setNodes],
  )

  return (
    <div className="flex h-full w-full">
      <NodeToolbar editable={editable} />
      <div className="relative flex-1">
        {editable && (
          <div className="absolute right-3 top-3 z-10 flex gap-2">
            <button
              className="rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-2 py-1 text-xs hover:bg-[hsl(var(--muted))]"
              disabled={!editable}
              onClick={removeSelectedAction}
              type="button"
            >
              删除选中
            </button>
          </div>
        )}
        <ReactFlow
          nodes={nodes}
          edges={edges}
          nodeTypes={nodeTypes}
          onNodesChange={onNodesChange}
          onEdgesChange={onEdgesChange}
          onConnect={onConnect}
          onNodeClick={onNodeClick}
          onPaneClick={onPaneClick}
          onDragOver={onDragOver}
          onDrop={onDrop}
          fitView
          panOnDrag
          zoomOnScroll
          proOptions={{ hideAttribution: true }}
          deleteKeyCode={editable ? ["Backspace", "Delete"] : []}
        >
          <MiniMap />
          <Controls />
        </ReactFlow>
      </div>
      {selectedNode && (
        <NodePropertyPanel
          node={selectedNode}
          onUpdate={handleNodeUpdate}
          onClose={() => setSelectedNodeId(null)}
        />
      )}
    </div>
  )
}

export function SimpleDagFlowEditor(props: SimpleDagFlowEditorProps) {
  return (
    <ReactFlowProvider>
      <SimpleDagFlowEditorInner {...props} />
    </ReactFlowProvider>
  )
}
