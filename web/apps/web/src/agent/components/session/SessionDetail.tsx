import * as sessionsApi from "../../api/sessions"
import { cn } from "../../lib/utils"
import { useChatStore } from "../../stores/chat-store"
import { useSessionStore } from "../../stores/session-store"
import * as Tooltip from "@radix-ui/react-tooltip"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { HelpCircle } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"

type CheckpointTree = Awaited<ReturnType<typeof sessionsApi.getSessionCheckpoints>>
type CheckpointNode = CheckpointTree["nodes"][number]

const ROW_HEIGHT = 32
const SVG_WIDTH = 44

interface LayoutNode {
  id: string
  column: number
  row: number
  parentRow: number | null
  parentColumn: number | null
  isActive: boolean
  isCurrent: boolean
  isVirtual: boolean
  preview: string
  content: string
}

interface LayoutGraph {
  nodes: LayoutNode[]
  hasCycle: boolean
  maxColumn: number
  maxRow: number
}

export function SessionDetailTrigger({
  onClick,
  showReplayDot = false,
}: {
  onClick: () => void
  showReplayDot?: boolean
}) {
  return (
    <div className="flex items-center gap-1.5">
      <button
        type="button"
        onClick={onClick}
        className="flex items-center gap-1.5 text-[10px] font-medium tracking-[0.18em] text-[hsl(var(--muted-foreground))] uppercase transition-colors hover:text-[hsl(var(--foreground))]"
      >
        <span>历史回溯</span>
        <HelpCircle size={12} />
      </button>
      {showReplayDot ? (
        <Tooltip.Provider delayDuration={150}>
          <Tooltip.Root>
            <Tooltip.Trigger asChild>
              <span
                className="h-[5px] w-[5px] shrink-0 rounded-full bg-[hsl(var(--swf-warning))]"
                aria-label="当前属于回放模式"
              />
            </Tooltip.Trigger>
            <Tooltip.Portal>
              <Tooltip.Content
                side="top"
                className="z-[60] rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--popover))] px-2 py-1 text-[11px] text-[hsl(var(--popover-foreground))] shadow-lg"
              >
                当前属于回放模式
                <Tooltip.Arrow className="fill-[hsl(var(--popover))]" />
              </Tooltip.Content>
            </Tooltip.Portal>
          </Tooltip.Root>
        </Tooltip.Provider>
      ) : null}
    </div>
  )
}

export function SessionDetail({
  sessionId,
  onCheckout,
}: {
  sessionId: string
  /** Fired after a node was restored, so a popover host can close itself. */
  onCheckout?: () => void
}) {
  const [pendingNodeId, setPendingNodeId] = useState<string | null>(null)
  const isStreaming = useChatStore((state) => state.isStreaming[sessionId] ?? false)
  const setRewindDraft = useSessionStore((state) => state.setRewindDraft)
  const reloadSessionHistory = useSessionStore((state) => state.reloadSessionHistory)
  const queryClient = useQueryClient()
  const { data: tree } = useQuery({
    queryKey: ["checkpoints", sessionId],
    queryFn: ({ signal }) => sessionsApi.getSessionCheckpoints(sessionId, { signal }),
  })
  const prevStreamingRef = useRef(isStreaming)
  useEffect(() => {
    if (prevStreamingRef.current && !isStreaming) {
      void queryClient.invalidateQueries({ queryKey: ["checkpoints", sessionId] })
    }
    prevStreamingRef.current = isStreaming
  }, [isStreaming, queryClient, sessionId])

  const hasHistory = (tree?.nodes.length ?? 0) > 0
  const layout = useMemo(() => buildLayoutNodes(tree), [tree])
  const nodeMap = useMemo(
    () => new Map((tree?.nodes ?? []).map((node) => [node.id, node])),
    [tree],
  )
  const isBusy = isStreaming || pendingNodeId !== null
  const graphHeight = Math.max((layout.maxRow + 1) * ROW_HEIGHT, ROW_HEIGHT)
  const graphWidth = Math.max(SVG_WIDTH, getColumnX(layout.maxColumn) + 12)

  async function checkoutNode(node: CheckpointNode, position: "before" | "turn_end") {
    if (isBusy) {
      return
    }

    setPendingNodeId(node.id)

    try {
      const result = await sessionsApi.checkoutSession(sessionId, node.id, position)
      if (result.position === "before" && result.content.trim()) {
        setRewindDraft(sessionId, result.content)
      } else {
        // turn_end: clear input by setting empty string (null = no-op in ChatInput)
        setRewindDraft(sessionId, "")
      }
      reloadSessionHistory(sessionId)
      await queryClient.invalidateQueries({ queryKey: ["checkpoints", sessionId] })
      onCheckout?.()
    } finally {
      setPendingNodeId(null)
    }
  }

  async function handleVirtualClick(node: LayoutNode) {
    if (isBusy || !node.isVirtual) return
    const leafId = node.content
    if (!leafId) return
    if (node.isActive) return
    const sourceNode = nodeMap.get(leafId)
    if (!sourceNode) return
    await checkoutNode(sourceNode, "turn_end")
  }

  async function handleNodeSelect(node: LayoutNode) {
    if (isBusy) {
      return
    }

    const sourceNode = nodeMap.get(node.id)
    if (!sourceNode) {
      return
    }

    await checkoutNode(sourceNode, "before")
  }

  if (!hasHistory) return null

  return (
    <Tooltip.Provider delayDuration={200}>
      <div className="flex max-h-52 justify-center overflow-x-auto overflow-y-auto">
              <div className="relative" style={{ height: graphHeight, width: graphWidth }}>
                <svg
                  aria-hidden="true"
                  className="pointer-events-none absolute left-0 top-0 z-10 overflow-visible"
                  width={graphWidth}
                  height={graphHeight}
                  viewBox={`0 0 ${graphWidth} ${graphHeight}`}
                  fill="none"
                >
                  {layout.nodes.map((node) => {
                    if (node.parentRow == null || node.parentColumn == null) {
                      return null
                    }

                    const childStroke = node.isActive
                      ? "hsl(var(--primary))"
                      : "hsl(var(--muted-foreground))"

                    return (
                      <path
                        key={`path-${node.id}`}
                        d={buildEdgePath(
                          getColumnX(node.parentColumn),
                          getRowY(node.parentRow),
                          getColumnX(node.column),
                          getRowY(node.row),
                        )}
                        stroke={childStroke}
                        strokeOpacity={node.isActive ? 0.95 : 0.45}
                        strokeWidth={node.isActive ? 1.8 : 1.4}
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        strokeDasharray={node.isVirtual ? "3 3" : undefined}
                      />
                    )
                  })}
                </svg>

                <div className="relative z-0 h-full">
                  {layout.nodes.map((node) => {
                    const isPendingNode = pendingNodeId === node.id
                    const color = node.isActive
                      ? "hsl(var(--primary))"
                      : "hsl(var(--muted-foreground))"
                    const previewText = node.isVirtual
                      ? isPendingNode
                        ? "切换中..."
                        : ""
                      : isPendingNode
                        ? "切换中..."
                        : node.preview
                    const shouldShowTooltip = !node.isVirtual || Boolean(previewText)
                    const button = (
                      <button
                        type="button"
                        onClick={() =>
                          void (node.isVirtual ? handleVirtualClick(node) : handleNodeSelect(node))
                        }
                        disabled={isBusy}
                        aria-current={!node.isVirtual && node.isCurrent ? "step" : undefined}
                        aria-label={node.isVirtual ? "切换到该分支" : node.preview}
                        className={cn(
                          "absolute z-20 h-8 w-6 overflow-visible",
                          isBusy ? "cursor-not-allowed opacity-60" : "cursor-pointer",
                        )}
                        style={{
                          top: node.row * ROW_HEIGHT,
                          left: getColumnX(node.column) - 12,
                        }}
                      >
                        <span
                          aria-hidden="true"
                          className="absolute left-0 top-0 h-8 w-6"
                        >
                          <svg
                            aria-hidden="true"
                            role="img"
                            className="pointer-events-none absolute left-0 top-0 h-full w-full overflow-visible"
                            width={24}
                            height={ROW_HEIGHT}
                            viewBox={`0 0 24 ${ROW_HEIGHT}`}
                            fill="none"
                          >
                            {node.isVirtual ? (
                              <circle
                                cx={12}
                                cy={ROW_HEIGHT / 2}
                                r={3.5}
                                fill="none"
                                stroke={color}
                                strokeWidth={1.2}
                                strokeDasharray="2 2"
                                opacity={0.7}
                              />
                            ) : (
                              <g>
                                {node.isCurrent ? (
                                  <circle
                                    cx={12}
                                    cy={ROW_HEIGHT / 2}
                                    r={9}
                                    fill={color}
                                    opacity={0.18}
                                  />
                                ) : null}
                                <circle
                                  cx={12}
                                  cy={ROW_HEIGHT / 2}
                                  r={node.isCurrent ? 5.5 : 4}
                                  fill={color}
                                />
                              </g>
                            )}
                          </svg>
                        </span>
                      </button>
                    )

                    if (!shouldShowTooltip) {
                      return <div key={node.id}>{button}</div>
                    }

                    return (
                      <Tooltip.Root key={node.id}>
                        <Tooltip.Trigger asChild>{button}</Tooltip.Trigger>
                        <Tooltip.Portal>
                          <Tooltip.Content
                            side="right"
                            sideOffset={8}
                            className={cn(
                              // z-[60]：这张图会被放进回溯弹层（z-50 且背景不透明），
                              // 消息预览不抬到弹层之上就会被它的背景吃掉。
                              "z-[60] rounded-md border border-border bg-popover px-2 py-1 text-xs text-foreground shadow-md",
                              !node.isVirtual && node.isCurrent && "font-semibold",
                            )}
                          >
                            {previewText}
                          </Tooltip.Content>
                        </Tooltip.Portal>
                      </Tooltip.Root>
                    )
                  })}
                </div>
              </div>
            </div>
    </Tooltip.Provider>
  )
}

function buildLayoutNodes(tree: CheckpointTree | undefined): LayoutGraph {
  if (!tree || tree.nodes.length === 0) {
    return { nodes: [], hasCycle: false, maxColumn: 0, maxRow: 0 }
  }

  const nodeMap = new Map(tree.nodes.map((node) => [node.id, node]))
  const order = new Map(tree.nodes.map((node, index) => [node.id, index]))
  const childrenMap = new Map<string | null, CheckpointNode[]>()

  for (const node of tree.nodes) {
    const parentId = node.parent_id && nodeMap.has(node.parent_id) ? node.parent_id : null
    const siblings = childrenMap.get(parentId) ?? []
    siblings.push(node)
    childrenMap.set(parentId, siblings)
  }

  const activeIds = new Set<string>()
  const activeVisited = new Set<string>()
  const leafId = tree.leaf_id
  let current = tree.leaf_id

  while (current && nodeMap.has(current) && !activeVisited.has(current)) {
    activeIds.add(current)
    activeVisited.add(current)
    current = nodeMap.get(current)?.parent_id ?? null
  }

  const layoutNodes: LayoutNode[] = []
  const placed = new Set<string>()
  const visiting = new Set<string>()
  let nextColumn = 1
  let maxColumn = 0
  let maxRow = 0
  let hasCycle = false

  const rootSort = (a: CheckpointNode, b: CheckpointNode) =>
    (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0)

  const childSort = (a: CheckpointNode, b: CheckpointNode) =>
    (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0)

  const allocateColumn = () => {
    const fresh = nextColumn
    nextColumn += 1
    return fresh
  }

  function walk(node: CheckpointNode, parent: LayoutNode | null, column: number, row: number) {
    if (visiting.has(node.id)) {
      hasCycle = true
      return
    }

    if (placed.has(node.id)) {
      return
    }

    visiting.add(node.id)
    maxColumn = Math.max(maxColumn, column)
    maxRow = Math.max(maxRow, row)

    const layoutNode: LayoutNode = {
      id: node.id,
      column,
      row,
      parentRow: parent?.row ?? null,
      parentColumn: parent?.column ?? null,
      isActive: activeIds.has(node.id),
      isCurrent: node.id === leafId,
      isVirtual: false,
      preview: formatPreview(node.content_preview),
      content: node.content,
    }

    layoutNodes.push(layoutNode)
    placed.add(node.id)

    const children = [...(childrenMap.get(node.id) ?? [])].sort(childSort)

    if (children.length === 0) {
      const virtualRow = row + 1
      maxRow = Math.max(maxRow, virtualRow)
      layoutNodes.push({
        id: `__virtual__${node.id}`,
        column,
        row: virtualRow,
        parentRow: layoutNode.row,
        parentColumn: layoutNode.column,
        isActive: activeIds.has(node.id),
        isCurrent: false,
        isVirtual: true,
        preview: "",
        content: node.id,
      })
    } else {
      for (const [index, child] of children.entries()) {
        if (visiting.has(child.id)) {
          hasCycle = true
          continue
        }

        const childColumn = index === 0 ? column : allocateColumn()
        walk(child, layoutNode, childColumn, row + 1)
      }
    }

    visiting.delete(node.id)
  }

  const roots = [...(childrenMap.get(null) ?? [])].sort(rootSort)
  for (const [index, root] of roots.entries()) {
    const rootColumn = index === 0 ? 0 : allocateColumn()
    walk(root, null, rootColumn, 0)
  }

  for (const node of [...tree.nodes].sort(rootSort)) {
    if (!placed.has(node.id)) {
      hasCycle = true
      const rootColumn = layoutNodes.length === 0 ? 0 : allocateColumn()
      walk(node, null, rootColumn, 0)
    }
  }

  return {
    nodes: layoutNodes,
    hasCycle,
    maxColumn,
    maxRow,
  }
}

function formatPreview(preview: string): string {
  const normalized = preview.replace(/\s+/g, " ").trim()
  return normalized.length > 0 ? normalized : "(空消息)"
}

function getColumnX(column: number): number {
  return 12 + column * 24
}

function getRowY(row: number): number {
  return row * ROW_HEIGHT + ROW_HEIGHT / 2
}

function buildEdgePath(fromX: number, fromY: number, toX: number, toY: number): string {
  if (fromX === toX || fromY === toY) {
    return `M ${fromX} ${fromY} L ${toX} ${toY}`
  }

  // Branch line: horizontal from parent to child column, then vertical down
  const r = Math.min(5, Math.abs(toX - fromX), Math.abs(toY - fromY))
  const dx = toX > fromX ? 1 : -1

  return [
    `M ${fromX} ${fromY}`,
    `H ${toX - dx * r}`,
    `A ${r} ${r} 0 0 ${dx > 0 ? 1 : 0} ${toX} ${fromY + r}`,
    `V ${toY}`,
  ].join(" ")
}
