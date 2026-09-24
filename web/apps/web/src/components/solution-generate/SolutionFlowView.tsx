import { useMemo, useState, useEffect, useRef, useCallback } from "react"
import {
  Loader2,
  Share2,
  AlertCircle,
} from "lucide-react"
import {
  Background,
  BackgroundVariant,
  type Edge,
  type Node,
  type NodeProps,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
} from "@xyflow/react"
import "@xyflow/react/dist/style.css"
import {
  DEFAULT_NODE_HEIGHT,
  GRAPH_RESOURCE_THEME,
  GRAPH_ROLE_THEME,
  GRAPH_SKILL_THEME,
  GRAPH_SOLUTION_THEME,
  type MeasuredMap,
  type MeasuredSize,
  NODE_WIDTH,
  buildNodesAndEdges,
  edgeTypes,
  roleEdgeColor,
  useRelationshipGraph,
} from "./solution-flow-graph"
import { type DetailItem, DetailPanel } from "./SolutionFlowDetailPanel"
import { ResourceNode, RoleNode, SkillNode, SolutionNode } from "./solution-flow-nodes"

// ===== Main FlowView =====

type FlowViewProps = {
  sessionId: string
  onSelectResource?: (resource: { id: string; name: string; type: string }) => void
}

export function SolutionFlowView({ sessionId }: FlowViewProps) {
  const { data, isLoading, error } = useRelationshipGraph(sessionId)
  const [detailItem, setDetailItem] = useState<DetailItem | null>(null)
  const closeDetail = useCallback(() => setDetailItem(null), [])

  // 列布局常量（同时被 buildNodesAndEdges 和 ColumnHeaders 使用，保持对齐）
  const CARD_W = NODE_WIDTH
  const COL_HGAP = 80
  const COL_START_X = 40

  // Measured sizes from each node's ResizeObserver. Populated after first paint, then
  // drives the per-row Y coordinates so long descriptions / extra stat chips never
  // overlap the next card down.
  const [measured, setMeasured] = useState<MeasuredMap>({})
  const reportMeasuredRef = useRef<(id: string, size: MeasuredSize) => void>(() => {})
  useEffect(() => {
    reportMeasuredRef.current = (id, size) => {
      setMeasured((prev) => {
        const existing = prev[id]
        if (existing && existing.width === size.width && existing.height === size.height) {
          return prev
        }
        return { ...prev, [id]: size }
      })
    }
  })

  const [viewportH, setViewportH] = useState<number | undefined>(undefined)
  const graphContainerRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const el = graphContainerRef.current
    if (!el) return
    const update = () => {
      const h = el.clientHeight
      if (h > 0) setViewportH(h)
    }
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const { nodes, edges } = useMemo(() => {
    if (!data) return { nodes: [], edges: [] }
    return buildNodesAndEdges(
      data,
      measured,
      (id, size) => reportMeasuredRef.current(id, size),
      {
        cardW: CARD_W,
        hGap: COL_HGAP,
        startX: COL_START_X,
      },
      viewportH,
    )
  }, [data, measured, viewportH, CARD_W])

  // Esc 键关闭详情面板
  useEffect(() => {
    if (!detailItem) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation()
        closeDetail()
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [detailItem, closeDetail])

  const nodeTypes = useMemo(() => ({
    solutionNode: SolutionNode as React.ComponentType<NodeProps>,
    roleNode: RoleNode as React.ComponentType<NodeProps>,
    skillNode: SkillNode as React.ComponentType<NodeProps>,
    resourceNode: ResourceNode as React.ComponentType<NodeProps>,
  }), [])

  const handleNodeClick = (_event: React.MouseEvent, node: Node) => {
    const kind = (node.data as Record<string, unknown>).kind as DetailItem["kind"]
    setDetailItem({ kind, data: node.data as Record<string, unknown> })
  }

  const handlePaneClick = () => {
    setDetailItem(null)
  }

  if (isLoading) {
    return (
      <div className="flex h-full items-center justify-center text-muted-foreground">
        <Loader2 className="h-5 w-5 animate-spin" />
      </div>
    )
  }

  if (error) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 px-4 text-center">
        <div className="flex h-10 w-10 items-center justify-center rounded-full bg-red-500/15">
          <AlertCircle size={18} className="text-red-400" />
        </div>
        <div>
          <p className="text-sm font-medium text-foreground">加载关系图谱失败</p>
          <p className="mt-1 text-xs text-muted-foreground">
            {error instanceof Error ? error.message : "请检查会话是否包含 solution_name/"}
          </p>
        </div>
      </div>
    )
  }

  if (!data || (!data.roles?.length && !data.skills?.length)) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 px-4 text-center">
        <div className="flex h-10 w-10 items-center justify-center rounded-full bg-muted text-muted-foreground">
          <Share2 size={18} />
        </div>
        <div>
          <p className="text-sm font-medium text-foreground">暂无关系图谱数据</p>
          <p className="mt-1 max-w-xs text-xs text-muted-foreground">
            请先在对话中配置 Solution，系统会自动生成关系图谱
          </p>
        </div>
      </div>
    )
  }

  return (
    <div className="relative h-full min-h-0 overflow-hidden rounded-xl border border-border bg-white">
      <ReactFlowProvider>
        <div ref={graphContainerRef} className="relative h-full w-full">
          <FlowCanvas
            nodes={nodes}
            edges={edges}
            nodeTypes={nodeTypes}
            edgeTypes={edgeTypes}
            measured={measured}
            onNodeClick={handleNodeClick}
            onPaneClick={handlePaneClick}
          />

          {/* Legend */}
          <div className="pointer-events-none absolute left-3 top-3 z-10 min-w-[220px] rounded-lg border border-border/60 bg-background/90 px-4 py-2.5 text-[10px] leading-relaxed text-muted-foreground shadow-sm backdrop-blur-sm">
            <div className="mb-1.5 text-[9px] font-semibold uppercase tracking-[0.12em] text-foreground/60">图例</div>
            <div className="flex flex-col gap-1">
              <LegendItem color={GRAPH_SOLUTION_THEME.accent} label="Solution" />
              <LegendItem color={GRAPH_ROLE_THEME.accent} label="角色" />
              <LegendItem color={GRAPH_SKILL_THEME.accent} label="技能" />
              <LegendItem color={GRAPH_RESOURCE_THEME.accent} label="资源" />
            </div>
            {(data?.roles?.length ?? 0) > 0 && (
              <div className="mt-2 flex flex-col gap-1 border-t border-border/40 pt-1.5">
                {(data?.roles ?? []).map((role, idx) => (
                  <LegendEdge
                    key={role.id}
                    color={roleEdgeColor(idx)}
                    label={role.name || role.id}
                  />
                ))}
              </div>
            )}
          </div>

          {/* Detail Panel */}
          <DetailPanel item={detailItem} onClose={() => setDetailItem(null)} />

          {/* Click hint */}
          {!detailItem && (
            <div className="pointer-events-none absolute bottom-3 left-1/2 z-10 -translate-x-1/2 rounded-full border border-border/50 bg-background/80 px-3 py-1 text-[9px] text-muted-foreground/70 shadow-sm backdrop-blur-sm">
              点击卡片查看详情 · 按 <kbd className="rounded bg-muted px-1 font-mono text-[9px]">Esc</kbd> 关闭
            </div>
          )}
        </div>
      </ReactFlowProvider>
    </div>
  )
}

// Inner component that mounts inside ReactFlowProvider. 使用 ResizeObserver
// 直接监听容器 DOM，按节点实测宽高和当前位置算出能装下整图的 viewport。
// 用 debounce 防止节点高度逐个上报时反复触发 fit 动画叠加造成抖動。
function FlowCanvas({
  nodes,
  edges,
  nodeTypes,
  edgeTypes: flowEdgeTypes,
  measured,
  onNodeClick,
  onPaneClick,
}: {
  nodes: Node[]
  edges: Edge[]
  nodeTypes: Record<string, React.ComponentType<NodeProps>>
  edgeTypes: typeof edgeTypes
  measured: MeasuredMap
  onNodeClick: (event: React.MouseEvent, node: Node) => void
  onPaneClick: () => void
}) {
  const { setViewport } = useReactFlow()
  const containerRef = useRef<HTMLDivElement>(null)
  const lastFitKeyRef = useRef<string>("")

  useEffect(() => {
    const el = containerRef.current
    if (!el) return

    const fit = () => {
      const rect = el.getBoundingClientRect()
      const w = Math.round(rect.width)
      const h = Math.round(rect.height)
      if (w <= 0 || h <= 0 || nodes.length === 0) return

      const minX = Math.min(...nodes.map((n) => n.position.x))
      const maxX = Math.max(
        ...nodes.map((n) => n.position.x + (measured[n.id]?.width ?? NODE_WIDTH)),
      )
      const minY = Math.min(...nodes.map((n) => n.position.y))
      const maxY = Math.max(
        ...nodes.map((n) => n.position.y + (measured[n.id]?.height ?? DEFAULT_NODE_HEIGHT)),
      )
      const graphW = maxX - minX
      const graphH = maxY - minY
      if (graphW <= 0 || graphH <= 0) return

      const PADDING = 60
      const horizontalZoom = (w - PADDING * 2) / graphW
      const verticalZoom = (h - PADDING * 2) / graphH
      const zoom = Math.min(1, horizontalZoom, verticalZoom)
      const finalZoom = Math.max(0.1, zoom)

      const x = (w - graphW * finalZoom) / 2 - minX * finalZoom
      const y = (h - graphH * finalZoom) / 2 - minY * finalZoom

      // key 同时包含布局位置：节点高度一个个上报时位置会变，等位置稳定再 fit
      const positionsKey = nodes
        .map((n) => `${n.position.x.toFixed(0)},${n.position.y.toFixed(0)}`)
        .join("|")
      const key = `${finalZoom.toFixed(3)}::${w}x${h}::${positionsKey}`
      if (lastFitKeyRef.current === key) return
      lastFitKeyRef.current = key

      setViewport({ x, y, zoom: finalZoom }, { duration: 300 })
    }

    // debounce：等测量稳定后再 fit，避免节点高度逐个上报时反复 fit 造成抖动
    let timer: ReturnType<typeof setTimeout> | undefined
    const debouncedFit = () => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(fit, 120)
    }

    // 首帧后立即 fit（不 debounce），保证进入 TAB 立刻有一次 fit
    const initialTimer = setTimeout(fit, 50)
    // 后续测量变化 / 容器 resize 都走 debounced
    const ro = new ResizeObserver(debouncedFit)
    ro.observe(el)

    return () => {
      clearTimeout(initialTimer)
      if (timer) clearTimeout(timer)
      ro.disconnect()
    }
  }, [nodes, measured, setViewport])

  return (
    <div ref={containerRef} className="h-full w-full">
      <ReactFlow
        className="h-full w-full"
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        edgeTypes={flowEdgeTypes}
        maxZoom={1.5}
        minZoom={0.05}
        nodesDraggable={false}
        nodesConnectable={false}
        zoomOnScroll
        panOnDrag
        onNodeClick={onNodeClick}
        onPaneClick={onPaneClick}
        proOptions={{ hideAttribution: true }}
      >
      <Background variant={BackgroundVariant.Dots} gap={24} size={1} color="hsl(var(--border) / 0.6)" />
      <style>{`
        .react-flow__node {
          transition: transform 420ms cubic-bezier(0.16, 1, 0.3, 1);
          will-change: transform;
        }
        .react-flow__node:hover {
          transition: transform 180ms cubic-bezier(0.16, 1, 0.3, 1);
        }
        .react-flow__edges {
          z-index: 2;
        }
        .react-flow__edge-path {
          stroke-linecap: round;
          fill: none;
        }
      `}</style>
    </ReactFlow>
    </div>
  )
}

function LegendItem({ color, label }: { color: string; label: string }) {
  const isHex = color.startsWith("#")
  return (
    <span className="inline-flex items-center gap-1.5">
      <span
        className={isHex ? "inline-block h-2.5 w-2.5 rounded-full" : `inline-block h-2.5 w-2.5 rounded-full ${color}`}
        style={isHex ? { backgroundColor: color } : undefined}
      />
      {label}
    </span>
  )
}

function LegendEdge({ color, label, dashed }: { color: string; label: string; dashed?: boolean }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <svg width="16" height="4" viewBox="0 0 16 4" className="shrink-0" aria-hidden="true">
        <line
          x1="0" y1="2" x2="16" y2="2"
          stroke={color}
          strokeWidth="2"
          strokeDasharray={dashed ? "4 2" : undefined}
        />
      </svg>
      {label}
    </span>
  )
}
