import {
  Background,
  BaseEdge,
  Controls,
  type EdgeProps,
  Handle,
  type Edge,
  type Node,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useEdgesState,
  useNodesState,
} from "@xyflow/react"
import "@xyflow/react/dist/style.css"
import type { ArchitectureNode, ArchitecturePayload } from "@/agent"
import { Dialog, DialogContent, DialogTitle } from "@blade-hq/ui/composites/dialog"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@blade-hq/ui/composites/select"
import { Building2, GitBranch, Plus, Trash2, X } from "lucide-react"
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react"

const NODE_WIDTH = 220
const NODE_HEIGHT = 108
const HORIZONTAL_GAP = 96
const VERTICAL_GAP = 72

type ArchitectureNodeData = {
  item: ArchitectureNode
  editable: boolean
  onAddChild: (parentId: string) => void
  onManageDashedParents: (nodeId: string) => void
}

function OrgChartEdge({
  sourceX,
  sourceY,
  targetX,
  targetY,
  style,
}: EdgeProps) {
  const startY = sourceY
  const endY = targetY
  const midY = sourceY + Math.max(48, (targetY - sourceY) / 2)
  const path = `M ${sourceX},${startY} L ${sourceX},${midY} L ${targetX},${midY} L ${targetX},${endY}`
  return <BaseEdge path={path} style={style} />
}

function childMap(nodes: ArchitectureNode[]): Map<string, string[]> {
  const children = new Map<string, string[]>()
  for (const node of nodes) {
    if (!node.parent_id) continue
    const list = children.get(node.parent_id) ?? []
    list.push(node.id)
    children.set(node.parent_id, list)
  }
  return children
}

function layoutArchitecture(payload: ArchitecturePayload): Map<string, { x: number; y: number }> {
  const positions = new Map<string, { x: number; y: number }>()
  const children = childMap(payload.nodes)
  const root = payload.nodes.find((node) => !node.parent_id) ?? payload.nodes[0]
  if (!root) return positions

  const nodeById = new Map(payload.nodes.map((node) => [node.id, node]))
  const visited = new Set<string>()
  const xGap = NODE_WIDTH + HORIZONTAL_GAP
  const yGap = NODE_HEIGHT + VERTICAL_GAP
  let nextLeafX = 0

  const place = (nodeId: string, depth: number): number => {
    if (visited.has(nodeId)) return positions.get(nodeId)?.x ?? nextLeafX
    visited.add(nodeId)
    const childIds = (children.get(nodeId) ?? []).filter((childId) => nodeById.has(childId))
    if (childIds.length === 0) {
      const x = nextLeafX
      nextLeafX += xGap
      positions.set(nodeId, { x, y: depth * yGap })
      return x
    }
    const childXs = childIds.map((childId) => place(childId, depth + 1))
    const x = (childXs[0] + childXs[childXs.length - 1]) / 2
    positions.set(nodeId, { x, y: depth * yGap })
    return x
  }

  place(root.id, 0)
  for (const node of payload.nodes) {
    if (visited.has(node.id)) continue
    positions.set(node.id, { x: nextLeafX, y: 0 })
    nextLeafX += xGap
  }

  const minX = Math.min(...Array.from(positions.values()).map((position) => position.x))
  const maxX = Math.max(...Array.from(positions.values()).map((position) => position.x))
  const offsetX = -((minX + maxX) / 2)
  for (const [nodeId, position] of positions.entries()) {
    positions.set(nodeId, { ...position, x: position.x + offsetX })
  }
  return positions
}

function architectureToFlow(payload: ArchitecturePayload, data: Omit<ArchitectureNodeData, "item">) {
  const positions = layoutArchitecture(payload)
  const nodes: Node<ArchitectureNodeData>[] = payload.nodes.map((item, index) => ({
    id: item.id,
    type: "architecture",
    position: positions.get(item.id) ?? { x: index * 220, y: 0 },
    data: { ...data, item },
  }))
  const edges: Edge[] = []
  for (const node of payload.nodes) {
    if (node.parent_id) {
      edges.push({
        id: `parent:${node.parent_id}:${node.id}`,
        source: node.parent_id,
        target: node.id,
        type: "orgChart",
      })
    }
    for (const parentId of node.dashed_parent_ids ?? []) {
      edges.push({
        id: `dashed:${parentId}:${node.id}`,
        source: parentId,
        target: node.id,
        type: "orgChart",
        animated: true,
        style: { strokeDasharray: "6 6" },
      })
    }
  }
  return { nodes, edges }
}

function nextNodeId(nodes: ArchitectureNode[]) {
  let index = nodes.length + 1
  const existing = new Set(nodes.map((node) => node.id))
  while (existing.has(`node_${index}`)) index += 1
  return `node_${index}`
}

const ArchitectureNodeView = memo(function ArchitectureNodeView({ data }: { data: ArchitectureNodeData }) {
  return (
    <div className="h-[108px] w-[220px] rounded-lg border border-border bg-card shadow-sm">
      <Handle type="target" position={Position.Top} className="opacity-0" />
      <div className="flex h-[64px] items-center gap-2.5 border-b border-border px-3">
        <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-muted">
          <Building2 className="h-3.5 w-3.5" />
        </span>
        <div className="min-w-0 flex-1 truncate text-sm font-medium">{data.item.name}</div>
      </div>
      <div className="flex h-[42px] items-center gap-1.5 px-3">
        <button
          className="inline-flex h-7 w-7 items-center justify-center rounded hover:bg-muted disabled:opacity-40"
          disabled={!data.editable}
          onClick={() => data.onAddChild(data.item.id)}
          title="新增下级"
          type="button"
        >
          <Plus className="h-4 w-4" />
        </button>
        <button
          className="inline-flex h-7 w-7 items-center justify-center rounded hover:bg-muted disabled:opacity-40"
          disabled={!data.editable}
          onClick={() => data.onManageDashedParents(data.item.id)}
          title="编辑虚线汇报上级"
          type="button"
        >
          <GitBranch className="h-4 w-4" />
        </button>
      </div>
      <Handle type="source" position={Position.Bottom} className="opacity-0" />
    </div>
  )
})

const nodeTypes = { architecture: ArchitectureNodeView }
const edgeTypes = { orgChart: OrgChartEdge }

interface ArchitectureFlowEditorProps {
  architecture: ArchitecturePayload
  editable: boolean
  onChange: (architecture: ArchitecturePayload) => void
}

function ArchitectureFlowEditorInner({ architecture, editable, onChange }: ArchitectureFlowEditorProps) {
  const [payload, setPayload] = useState<ArchitecturePayload>(architecture)
  const [addChildParentId, setAddChildParentId] = useState<string | null>(null)
  const [childName, setChildName] = useState("")
  const [manageDashedNodeId, setManageDashedNodeId] = useState<string | null>(null)
  const [selectedDashedParentId, setSelectedDashedParentId] = useState("")
  const prevInputRef = useRef(JSON.stringify(architecture))

  useEffect(() => {
    const key = JSON.stringify(architecture)
    if (key === prevInputRef.current) return
    prevInputRef.current = key
    setPayload(architecture)
  }, [architecture])

  const updatePayload = useCallback((updater: (current: ArchitecturePayload) => ArchitecturePayload) => {
    setPayload((current) => {
      const next = updater(current)
      prevInputRef.current = JSON.stringify(next)
      onChange(next)
      return next
    })
  }, [onChange])

  const openAddChildDialog = useCallback((parentId: string) => {
    if (!editable) return
    setAddChildParentId(parentId)
    setChildName("")
  }, [editable])

  const createChild = useCallback(() => {
    if (!editable || !addChildParentId || !childName.trim()) return
    updatePayload((current) => {
      const child: ArchitectureNode = {
        id: nextNodeId(current.nodes),
        name: childName.trim(),
        parent_id: addChildParentId,
        dashed_parent_ids: [],
      }
      return { ...current, nodes: [...current.nodes, child] }
    })
    setAddChildParentId(null)
    setChildName("")
  }, [addChildParentId, childName, editable, updatePayload])

  const openDashedParentDialog = useCallback((nodeId: string) => {
    if (!editable) return
    setManageDashedNodeId(nodeId)
    setSelectedDashedParentId("")
  }, [editable])

  const addDashedParent = useCallback(() => {
    if (!editable || !manageDashedNodeId || !selectedDashedParentId) return
    updatePayload((current) => ({
      ...current,
      nodes: current.nodes.map((node) => {
        if (node.id !== manageDashedNodeId) return node
        const dashedParentIds = node.dashed_parent_ids ?? []
        if (dashedParentIds.includes(selectedDashedParentId)) return node
        return { ...node, dashed_parent_ids: [...dashedParentIds, selectedDashedParentId] }
      }),
    }))
    setSelectedDashedParentId("")
  }, [editable, manageDashedNodeId, selectedDashedParentId, updatePayload])

  const removeDashedParent = useCallback((nodeId: string, parentId: string) => {
    if (!editable) return
    updatePayload((current) => ({
      ...current,
      nodes: current.nodes.map((node) => (
        node.id === nodeId
          ? { ...node, dashed_parent_ids: (node.dashed_parent_ids ?? []).filter((id) => id !== parentId) }
          : node
      )),
    }))
  }, [editable, updatePayload])

  const flow = useMemo(() => architectureToFlow(payload, {
    editable,
    onAddChild: openAddChildDialog,
    onManageDashedParents: openDashedParentDialog,
  }), [editable, openAddChildDialog, openDashedParentDialog, payload])

  const [nodes, setNodes, onNodesChange] = useNodesState<Node<ArchitectureNodeData>>(flow.nodes)
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>(flow.edges)

  useEffect(() => {
    setNodes(flow.nodes)
    setEdges(flow.edges)
  }, [flow.edges, flow.nodes, setEdges, setNodes])

  const addChildParent = payload.nodes.find((node) => node.id === addChildParentId) ?? null
  const managedNode = payload.nodes.find((node) => node.id === manageDashedNodeId) ?? null
  const dashedParentIds = managedNode?.dashed_parent_ids ?? []
  const dashedParents = dashedParentIds
    .map((parentId) => payload.nodes.find((node) => node.id === parentId))
    .filter((node): node is ArchitectureNode => Boolean(node))
  const availableDashedParents = payload.nodes.filter(
    (node) => (
      managedNode
      && node.id !== managedNode.id
      && node.id !== managedNode.parent_id
      && !dashedParentIds.includes(node.id)
    ),
  )

  return (
    <div className="relative h-full w-full">
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        nodesDraggable={editable}
        nodesConnectable={false}
        elementsSelectable={false}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        fitView
        panOnDrag
        zoomOnScroll
        proOptions={{ hideAttribution: true }}
      >
        <Background />
        <Controls />
      </ReactFlow>

      <Dialog
        open={addChildParent !== null}
        onOpenChange={(open) => {
          if (!open) setAddChildParentId(null)
        }}
      >
        <DialogContent showCloseButton={false} className="w-full max-w-sm gap-0 rounded-lg p-4 shadow-xl">
          <div className="flex items-center justify-between">
            <DialogTitle className="text-sm font-semibold">添加下级</DialogTitle>
            <button className="rounded p-1 hover:bg-muted" onClick={() => setAddChildParentId(null)} type="button" aria-label="关闭">
              <X className="h-4 w-4" />
            </button>
          </div>
          <div className="mt-3 text-xs text-muted-foreground">上级：{addChildParent?.name}</div>
          <input
            className="mt-3 w-full rounded-md border border-border bg-background px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-ring"
            value={childName}
            onChange={(event) => setChildName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") createChild()
            }}
            placeholder="输入下级名称"
          />
          <div className="mt-4 flex justify-end gap-2">
            <button className="rounded-md border border-border px-3 py-1.5 text-sm" onClick={() => setAddChildParentId(null)} type="button">
              取消
            </button>
            <button
              className="rounded-md bg-primary px-3 py-1.5 text-sm text-primary-foreground disabled:opacity-50"
              disabled={!childName.trim()}
              onClick={createChild}
              type="button"
            >
              添加
            </button>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog
        open={managedNode !== null}
        onOpenChange={(open) => {
          if (!open) setManageDashedNodeId(null)
        }}
      >
        <DialogContent showCloseButton={false} className="w-full max-w-md gap-0 rounded-lg p-4 shadow-xl">
          {managedNode ? (
            <>
              <div className="flex items-center justify-between">
                <DialogTitle className="text-sm font-semibold">编辑虚线汇报上级</DialogTitle>
                <button className="rounded p-1 hover:bg-muted" onClick={() => setManageDashedNodeId(null)} type="button" aria-label="关闭">
                  <X className="h-4 w-4" />
                </button>
              </div>
              <div className="mt-3 text-xs text-muted-foreground">节点：{managedNode.name}</div>
              <div className="mt-3 flex gap-2">
                <Select
                  value={selectedDashedParentId}
                  onValueChange={setSelectedDashedParentId}
                >
                  <SelectTrigger className="h-auto min-w-0 flex-1 rounded-md border-border bg-background px-2 py-2 text-sm">
                    <SelectValue placeholder="选择上级" />
                  </SelectTrigger>
                  <SelectContent position="popper">
                    {availableDashedParents.map((node) => (
                      <SelectItem key={node.id} value={node.id}>{node.name}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <button
                  className="rounded-md bg-primary px-3 py-2 text-sm text-primary-foreground disabled:opacity-50"
                  disabled={!selectedDashedParentId}
                  onClick={addDashedParent}
                  type="button"
                >
                  添加
                </button>
              </div>
              <div className="mt-4 space-y-2">
                {dashedParents.length > 0 ? dashedParents.map((node) => (
                  <div className="flex items-center justify-between rounded-md border border-border px-3 py-2 text-sm" key={node.id}>
                    <span>{node.name}</span>
                    <button
                      className="inline-flex h-7 w-7 items-center justify-center rounded text-red-500 hover:bg-red-50"
                      onClick={() => removeDashedParent(managedNode.id, node.id)}
                      title="删除"
                      type="button"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                )) : (
                  <div className="rounded-md border border-dashed border-border px-3 py-4 text-center text-xs text-muted-foreground">
                    暂无虚线汇报上级
                  </div>
                )}
              </div>
            </>
          ) : null}
        </DialogContent>
      </Dialog>
    </div>
  )
}

export function ArchitectureFlowEditor(props: ArchitectureFlowEditorProps) {
  return (
    <ReactFlowProvider>
      <ArchitectureFlowEditorInner {...props} />
    </ReactFlowProvider>
  )
}
