import { sessionsApi } from "@/agent"

type HistoryNode = sessionsApi.HistoryNode
type ContentPart = sessionsApi.ContentPart
import { useQuery } from "@tanstack/react-query"
import { useMemo, useState, useCallback } from "react"
import { useLocation, useRoute } from "wouter"

// ── Types ──────────────────────────────────────────────────────────────

interface LayoutNode {
  node: HistoryNode
  col: number
  row: number
}

// ── Layout algorithm ───────────────────────────────────────────────────

function buildLayout(
  nodes: HistoryNode[],
  activeBranch: string | null,
): { layoutNodes: LayoutNode[]; colCount: number } {
  if (nodes.length === 0) return { layoutNodes: [], colCount: 0 }

  const byId = new Map(nodes.map((n) => [n.id, n]))
  // Build children map
  const childrenMap = new Map<string, string[]>()
  for (const n of nodes) {
    if (n.parent_id) {
      const arr = childrenMap.get(n.parent_id) ?? []
      arr.push(n.id)
      childrenMap.set(n.parent_id, arr)
    }
  }

  // Find roots (no parent or parent not in the set)
  const roots = nodes.filter((n) => !n.parent_id || !byId.has(n.parent_id))

  // Walk active branch first to get the main column
  const activePath = new Set<string>()
  if (activeBranch) {
    let cur: string | null = activeBranch
    while (cur && byId.has(cur)) {
      activePath.add(cur)
      cur = byId.get(cur)!.parent_id
    }
  }

  const layoutNodes: LayoutNode[] = []
  const nodeCol = new Map<string, number>()
  let nextCol = 0
  let rowCounter = 0

  // BFS-like traversal: process nodes level by level following parent chains
  function walkBranch(startId: string, col: number) {
    let cur: string | null = startId
    while (cur) {
      const node = byId.get(cur)
      if (!node || nodeCol.has(cur)) break
      nodeCol.set(cur, col)
      layoutNodes.push({ node, col, row: rowCounter++ })

      const children: string[] = childrenMap.get(cur) ?? []
      // Sort children: active branch first
      const sorted: string[] = [...children].sort((a, b) => {
        const aActive = activePath.has(a) ? 0 : 1
        const bActive = activePath.has(b) ? 0 : 1
        return aActive - bActive
      })

      // First child continues on this column, rest fork new columns
      cur = null
      for (let i = 0; i < sorted.length; i++) {
        if (nodeCol.has(sorted[i])) continue
        if (cur === null) {
          cur = sorted[i]
        } else {
          const forkCol = nextCol++
          walkBranch(sorted[i], forkCol)
        }
      }
    }
  }

  // Start with roots, active path root first
  const sortedRoots = [...roots].sort((a, b) => {
    const aActive = activePath.has(a.id) ? 0 : 1
    const bActive = activePath.has(b.id) ? 0 : 1
    return aActive - bActive
  })

  for (const root of sortedRoots) {
    if (nodeCol.has(root.id)) continue
    const col = nextCol++
    walkBranch(root.id, col)
  }

  // Re-sort by row for consistent rendering
  layoutNodes.sort((a, b) => a.row - b.row)

  return { layoutNodes, colCount: nextCol }
}

// ── Color helpers ──────────────────────────────────────────────────────

const ROLE_COLORS: Record<string, string> = {
  user: "bg-[hsl(var(--secondary-foreground))]",
  assistant: "bg-[hsl(var(--swf-success))]",
  tool: "bg-[hsl(var(--swf-warning))]",
  system: "bg-[hsl(var(--secondary-foreground))]",
}

const ROLE_LABELS: Record<string, string> = {
  user: "用户",
  assistant: "助手",
  tool: "工具",
  system: "系统",
  compaction: "上下文整理",
  deprecated: "已回溯",
}

const KIND_COLORS: Record<string, string> = {
  message: "",
  compaction: "bg-[hsl(var(--swf-danger))]",
  planning_summary: "bg-[hsl(var(--secondary-foreground))]",
  mark_deprecated: "bg-[hsl(var(--muted-foreground))]",
  restore_deprecated: "bg-[hsl(var(--muted-foreground))]",
}

function nodeColor(node: HistoryNode): string {
  if (node.is_deprecated) return "bg-[hsl(var(--muted-foreground))] opacity-50"
  return KIND_COLORS[node.kind] || ROLE_COLORS[node.role] || "bg-[hsl(var(--muted-foreground))]"
}

function roleBadge(node: HistoryNode): string {
  if (node.kind !== "message") return node.kind

  return node.role || "unknown"
}

// ── Components ─────────────────────────────────────────────────────────

function formatTokens(n: number): string {
  if (n === 0) return "-"
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
  return String(n)
}

function deriveFallbackSystemTokens(nodes: HistoryNode[]): number {
  if (nodes.length === 0) return 0
  const nodeIds = new Set(nodes.map((n) => n.id))
  const roots = nodes.filter((n) => !n.parent_id || !nodeIds.has(n.parent_id))
  const readPrompt = (n: HistoryNode) =>
    typeof n.usage?.prompt_tokens === "number" && n.usage.prompt_tokens > 0
      ? n.usage.prompt_tokens
      : 0
  const rootCandidates = roots.map(readPrompt).filter((n) => n > 0)
  if (rootCandidates.length > 0) return Math.min(...rootCandidates)
  const allCandidates = nodes.map(readPrompt).filter((n) => n > 0)
  return allCandidates.length > 0 ? Math.min(...allCandidates) : 0
}

function NodeDetailDialog({
  node,
  systemTokens = 0,
  toolsTokens = 0,
  onClose,
}: { node: HistoryNode; systemTokens?: number; toolsTokens?: number; onClose: () => void }) {
  const isSystemRoot = node.id === "__system_root__"
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      onClick={onClose}
      onKeyDown={(e) => {
        if (e.key === "Escape") onClose()
      }}
    >
      <div
        className="flex max-h-[80vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--background))] shadow-[var(--swf-shadow-overlay)]"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={() => {}}
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b px-4 py-3">
          <div className="flex items-center gap-2">
            <span
              className={`inline-block rounded px-2 py-0.5 text-xs font-medium text-[hsl(var(--background))] ${nodeColor(node)}`}
            >
              {roleBadge(node)}
            </span>
            <span className="text-xs text-[hsl(var(--muted-foreground))]">
              {node.id}
            </span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded p-1 text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))]"
          >
            <svg role="img" aria-label="关闭" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M18 6L6 18M6 6l12 12" />
            </svg>
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-auto p-4">
          {/* Meta info */}
          <div className="mb-4 grid grid-cols-2 gap-2 text-xs">
            <div>
              <span className="text-[hsl(var(--muted-foreground))]">类型: </span>
              <span className="font-medium">{node.kind}</span>
            </div>
            <div>
              <span className="text-[hsl(var(--muted-foreground))]">角色: </span>
              <span className="font-medium">{node.role || "-"}</span>
            </div>
            <div>
              <span className="text-[hsl(var(--muted-foreground))]">执行轮次: </span>
              <span className="font-medium">{node.loop_name}</span>
            </div>
            <div>
              <span className="text-[hsl(var(--muted-foreground))]">时间: </span>
              <span className="font-medium">
                {node.timestamp ? new Date(node.timestamp).toLocaleString() : "-"}
              </span>
            </div>
            <div>
              <span className="text-[hsl(var(--muted-foreground))]">上一节点: </span>
              <span className="font-mono font-medium">{node.parent_id ?? "null"}</span>
            </div>
            <div>
              <span className="text-[hsl(var(--muted-foreground))]">已废弃: </span>
              <span className="font-medium">{node.is_deprecated ? "是" : "否"}</span>
            </div>
          </div>

          {/* Token info */}
          {node.usage && (
            <div className="mb-4 rounded-lg border border-[hsl(var(--border))] p-3">
              <h4 className="mb-2 text-xs font-semibold text-[hsl(var(--muted-foreground))]">
                上下文用量
              </h4>
              <div className="grid grid-cols-4 gap-2 text-xs">
                {isSystemRoot ? (
                  <>
                    <div>
                      <div className="text-[hsl(var(--muted-foreground))]">系统</div>
                      <div className="font-mono font-medium">
                        {formatTokens(systemTokens)}
                      </div>
                    </div>
                    <div>
                      <div className="text-[hsl(var(--muted-foreground))]">工具</div>
                      <div className="font-mono font-medium">
                        {formatTokens(toolsTokens)}
                      </div>
                    </div>
                  </>
                ) : (
                  <>
                    <div>
                      <div className="text-[hsl(var(--muted-foreground))]">输入</div>
                      <div className="font-mono font-medium">
                        {formatTokens(node.usage.prompt_tokens ?? 0)}
                      </div>
                    </div>
                    <div>
                      <div className="text-[hsl(var(--muted-foreground))]">输出</div>
                      <div className="font-mono font-medium">
                        {formatTokens(node.usage.completion_tokens ?? 0)}
                      </div>
                    </div>
                  </>
                )}
                <div>
                  <div className="text-[hsl(var(--muted-foreground))]">合计</div>
                  <div className="font-mono font-medium">
                    {formatTokens(node.total_tokens)}
                  </div>
                </div>
                <div>
                  <div className="text-[hsl(var(--muted-foreground))]">变化</div>
                  <div className="font-mono font-medium">
                    {node.token_diff > 0 ? "+" : ""}
                    {formatTokens(node.token_diff)}
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* Tool calls */}
          {node.tool_calls && node.tool_calls.length > 0 && (
            <div className="mb-4">
              <h4 className="mb-2 text-xs font-semibold text-[hsl(var(--muted-foreground))]">
                工具调用
              </h4>
              <div className="space-y-2">
                {node.tool_calls.map((tc, i) => (
                  <div
                    key={tc.id ?? i}
                    className="rounded-lg border border-[hsl(var(--border))] p-2"
                  >
                    <div className="mb-1 text-xs font-medium">
                      {tc.function?.name ?? "unknown"}
                    </div>
                    <pre className="max-h-40 overflow-auto rounded bg-[hsl(var(--muted))] p-2 text-xs">
                      {(() => {
                        try {
                          return JSON.stringify(
                            JSON.parse(tc.function?.arguments ?? "{}"),
                            null,
                            2,
                          )
                        } catch {
                          return tc.function?.arguments ?? ""
                        }
                      })()}
                    </pre>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Content */}
          {node.content && (
            <div>
              <h4 className="mb-2 text-xs font-semibold text-[hsl(var(--muted-foreground))]">
                内容
              </h4>
              {typeof node.content === "string" ? (
                <pre className="max-h-80 overflow-auto whitespace-pre-wrap rounded-lg bg-[hsl(var(--muted))] p-3 text-xs leading-relaxed">
                  {node.content}
                </pre>
              ) : (
                <div className="space-y-2">
                  {(node.content as ContentPart[]).map((part, i) =>
                    part.type === "text" ? (
                      <pre
                        key={i}
                        className="max-h-80 overflow-auto whitespace-pre-wrap rounded-lg bg-[hsl(var(--muted))] p-3 text-xs leading-relaxed"
                      >
                        {part.text}
                      </pre>
                    ) : part.type === "image_url" ? (
                      <div key={i} className="rounded-lg border border-[hsl(var(--border))] p-2">
                        <div className="mb-1 text-[10px] text-[hsl(var(--muted-foreground))]">
                          image {part.image_url.detail ? `(${part.image_url.detail})` : ""}
                        </div>
                        <img
                          src={part.image_url.url}
                          alt={`image-${i}`}
                          className="max-h-60 max-w-full rounded object-contain"
                        />
                      </div>
                    ) : null,
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

// ── Main Page ──────────────────────────────────────────────────────────

export function HistoryPage() {
  const [, navigate] = useLocation()
  const [matched, params] = useRoute("/history/:sessionId")
  const sessionId = matched ? params?.sessionId : null

  const [selectedNode, setSelectedNode] = useState<HistoryNode | null>(null)
  const [filter, setFilter] = useState("")

  const { data, isLoading, error } = useQuery({
    queryKey: ["session-history", sessionId],
    queryFn: () => sessionsApi.getSessionHistory(sessionId!),
    enabled: !!sessionId,
  })

  // Inject a virtual "system" root node showing initial context size
  const nodesWithSystemRoot = useMemo(() => {
    if (!data || data.nodes.length === 0) return data?.nodes ?? []
    const systemTokens = (() => {
      if (typeof data.system_prompt_tokens === "number" && data.system_prompt_tokens >= 0) {
        return data.system_prompt_tokens
      }
      return deriveFallbackSystemTokens(data.nodes)
    })()
    const toolsTokens = (() => {
      if (typeof data.tools_tokens === "number" && data.tools_tokens >= 0) {
        return data.tools_tokens
      }
      return 0
    })()
    const systemAndToolsTokens = systemTokens + toolsTokens
    // Find the actual root nodes (no parent or parent not in set)
    const nodeIds = new Set(data.nodes.map((n) => n.id))
    const roots = data.nodes.filter((n) => !n.parent_id || !nodeIds.has(n.parent_id))
    const systemNode: HistoryNode = {
      id: "__system_root__",
      parent_id: null,
      kind: "message",
      role: "system",
      timestamp: roots[0]?.timestamp ?? "",
      preview: "初始上下文（系统+工具）",
      content: "",
      tool_calls: null,
      usage: systemAndToolsTokens > 0 ? { prompt_tokens: systemAndToolsTokens, total_tokens: systemAndToolsTokens } : null,
      total_tokens: systemAndToolsTokens,
      token_diff: systemAndToolsTokens,
      is_deprecated: false,
      loop_name: "root",
    }
    // Re-parent original roots to the system node
    const patched = data.nodes.map((n) =>
      roots.includes(n) ? { ...n, parent_id: "__system_root__" } : n,
    )
    return [systemNode, ...patched]
  }, [data])

  const { layoutNodes, colCount } = useMemo(() => {
    if (!data) return { layoutNodes: [], colCount: 0 }
    return buildLayout(nodesWithSystemRoot, data.active_branch)
  }, [data, nodesWithSystemRoot])

  // Build a map: nodeId → { prompt: next child's prompt_tokens, diff: delta from current node's prompt }
  const nextPromptMap = useMemo(() => {
    const map = new Map<string, { prompt: number; diff: number }>()
    if (!data) return map
    const nodes = nodesWithSystemRoot
    const byId = new Map(nodes.map((n) => [n.id, n]))
    // childrenMap: parentId → children nodes
    const childrenOf = new Map<string, HistoryNode[]>()
    for (const n of nodes) {
      if (n.parent_id) {
        const arr = childrenOf.get(n.parent_id) ?? []
        arr.push(n)
        childrenOf.set(n.parent_id, arr)
      }
    }
    // Find nearest ancestor with prompt_tokens, falling back to system node's prompt
    const systemPrompt = byId.get("__system_root__")?.usage?.prompt_tokens ?? 0
    function findAncestorPrompt(nodeId: string): number {
      let cur = byId.get(nodeId)?.parent_id
      while (cur) {
        if (cur === "__system_root__") return systemPrompt
        const entry = byId.get(cur)
        if (!entry) break
        const pt = entry.usage?.prompt_tokens
        if (typeof pt === "number" && pt > 0) return pt
        cur = entry.parent_id
      }
      return systemPrompt
    }
    for (const n of nodes) {
      const children = childrenOf.get(n.id)
      if (!children) continue
      for (const child of children) {
        const prompt = child.usage?.prompt_tokens
        if (typeof prompt === "number" && prompt > 0) {
          const prevPrompt = findAncestorPrompt(child.id)
          map.set(n.id, { prompt, diff: prompt - prevPrompt })
          break
        }
      }
    }
    return map
  }, [data, nodesWithSystemRoot])

  const filteredLayoutNodes = useMemo(() => {
    if (!filter) return layoutNodes
    const lower = filter.toLowerCase()
    return layoutNodes.filter(
      (ln) =>
        ln.node.role.includes(lower) ||
        ln.node.kind.includes(lower) ||
        ln.node.preview.toLowerCase().includes(lower) ||
        ln.node.id.toLowerCase().includes(lower),
    )
  }, [layoutNodes, filter])

  const handleNodeClick = useCallback((node: HistoryNode) => {
    setSelectedNode(node)
  }, [])

  if (!sessionId) {
    navigate("/chat")
    return null
  }

  const isSingleBranch = colCount <= 1
  const COL_WIDTH = isSingleBranch ? 720 : 340
  const ROW_HEIGHT = isSingleBranch ? 82 : 64
  const nodeLeftOffset = isSingleBranch ? 52 : 20
  const lineXOffset = isSingleBranch ? 68 : 150
  const nodeWidth = isSingleBranch ? 620 : COL_WIDTH - 40
  const canvasWidth = isSingleBranch ? 720 : colCount * COL_WIDTH + 40

  return (
    <div className="flex h-screen flex-col bg-[hsl(var(--background))]">
      {/* Header */}
      <div className="flex shrink-0 items-center gap-3 border-b border-[hsl(var(--border))] px-4 py-3">
        <button
          type="button"
          onClick={() => navigate(`/chat/${sessionId}`)}
          className="rounded p-1 text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))]"
        >
          <svg role="img" aria-label="返回" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M19 12H5M12 19l-7-7 7-7" />
          </svg>
        </button>
        <h1 className="flex items-baseline gap-2 text-sm font-semibold">
          <span>会话历史</span>
          <span className="font-mono text-xs font-normal text-[hsl(var(--muted-foreground))]">
            {sessionId}
          </span>
        </h1>
        {data && (
          <span className="rounded-full border border-[hsl(var(--border))] px-2 py-0.5 text-xs text-[hsl(var(--muted-foreground))]">
            {data.nodes.length} 个节点 / {data.branches.length} 条分支
          </span>
        )}
        <div className="ml-auto flex items-center gap-2">
          <a
            href={`/debug/${sessionId}`}
            target="_blank"
            rel="noreferrer"
            className="rounded-md border border-[hsl(var(--border))] px-3 py-1 text-xs text-[hsl(var(--foreground))] hover:bg-[hsl(var(--muted))]"
          >
            查看模型请求
          </a>
          <input
            type="text"
            placeholder="搜索节点..."
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            className="w-48 rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-2 py-1 text-xs outline-none focus:ring-1 focus:ring-[hsl(var(--ring))]"
          />
        </div>
      </div>

      {/* Legend */}
      <div className="flex shrink-0 items-center gap-4 border-b border-[hsl(var(--border))] px-4 py-2 text-xs">
        <span className="text-[hsl(var(--muted-foreground))]">图例:</span>
        {Object.entries(ROLE_COLORS).map(([role, color]) => (
          <span key={role} className="flex items-center gap-1">
            <span className={`inline-block h-2.5 w-2.5 rounded-full ${color}`} />
            {ROLE_LABELS[role] ?? role}
          </span>
        ))}
        <span className="flex items-center gap-1">
          <span className="inline-block h-2.5 w-2.5 rounded-full bg-[hsl(var(--swf-danger))]" />
          {ROLE_LABELS.compaction}
        </span>
        <span className="flex items-center gap-1">
          <span className="inline-block h-2.5 w-2.5 rounded-full bg-[hsl(var(--muted-foreground))] opacity-50" />
          {ROLE_LABELS.deprecated}
        </span>
      </div>

      {/* Content */}
      <div className="flex-1 overflow-auto p-4">
        {isLoading && (
          <div className="flex items-center justify-center py-20 text-sm text-[hsl(var(--muted-foreground))]">
            加载中...
          </div>
        )}
        {error && (
          <div className="flex items-center justify-center py-20 text-sm text-[hsl(var(--swf-danger))]">
            加载失败: {String(error)}
          </div>
        )}
        {data && filteredLayoutNodes.length === 0 && !isLoading && (
          <div className="flex items-center justify-center py-20 text-sm text-[hsl(var(--muted-foreground))]">
            {filter ? "无匹配节点" : "暂无历史记录"}
          </div>
        )}
        {data && filteredLayoutNodes.length > 0 && (
          <div
            className="relative"
            style={{
              width: canvasWidth,
              height: filteredLayoutNodes.length * ROW_HEIGHT + 40,
            }}
          >
            {/* Connection lines (SVG) */}
            <svg
              role="img"
              aria-label="节点连线"
              className="pointer-events-none absolute inset-0"
              style={{
                width: canvasWidth,
                height: filteredLayoutNodes.length * ROW_HEIGHT + 40,
              }}
            >
              {filteredLayoutNodes.map((ln) => {
                if (!ln.node.parent_id) return null
                const parentLayout = filteredLayoutNodes.find(
                  (p) => p.node.id === ln.node.parent_id,
                )
                if (!parentLayout) return null
                const x1 = parentLayout.col * COL_WIDTH + lineXOffset
                const y1 = filteredLayoutNodes.indexOf(parentLayout) * ROW_HEIGHT + 48
                const x2 = ln.col * COL_WIDTH + lineXOffset
                const y2 = filteredLayoutNodes.indexOf(ln) * ROW_HEIGHT + 16
                const isCrossCol = parentLayout.col !== ln.col
                return (
                  <path
                    key={`${ln.node.parent_id}-${ln.node.id}`}
                    d={
                      isCrossCol
                        ? `M${x1},${y1} C${x1},${(y1 + y2) / 2} ${x2},${(y1 + y2) / 2} ${x2},${y2}`
                        : `M${x1},${y1} L${x2},${y2}`
                    }
                    stroke="hsl(var(--border))"
                    strokeWidth="1.5"
                    fill="none"
                    strokeDasharray={isCrossCol ? "4,3" : undefined}
                  />
                )
              })}
            </svg>

            {/* Nodes */}
            {filteredLayoutNodes.map((ln, idx) => {
              const isActive = data.active_branch === ln.node.id
              return (
                <button
                  type="button"
                  key={ln.node.id}
                  className={`absolute flex items-center gap-2 rounded-lg border px-3 py-1.5 text-left text-xs transition-colors hover:border-[hsl(var(--ring))] ${
                    isActive
                      ? "border-[hsl(var(--border))] bg-[hsl(var(--muted))]"
                      : "border-[hsl(var(--border))] bg-[hsl(var(--background))]"
                  } ${ln.node.is_deprecated ? "opacity-50" : ""}`}
                  style={{
                    left: ln.col * COL_WIDTH + nodeLeftOffset,
                    top: idx * ROW_HEIGHT,
                    width: nodeWidth,
                    height: ROW_HEIGHT - 14,
                  }}
                  onClick={() => handleNodeClick(ln.node)}
                  title={ln.node.id}
                >
                  {/* Role dot */}
                  <span
                    className={`inline-block h-2.5 w-2.5 shrink-0 rounded-full ${nodeColor(ln.node)}`}
                  />
                  {/* Preview */}
                  <span className="min-w-0 flex-1 truncate">
                    {ln.node.preview || ln.node.kind}
                  </span>
                  {/* Token badges: completion (this node) + prompt (next node) */}
                  <span className="flex shrink-0 items-center gap-1.5 font-mono text-[10px]">
                    {(ln.node.usage?.completion_tokens ?? 0) > 0 && (
                      <span className="text-[hsl(var(--swf-success))]" title="Completion tokens">
                        +{formatTokens(ln.node.usage!.completion_tokens!)}
                      </span>
                    )}
                    {ln.node.id === "__system_root__"
                      ? (ln.node.usage?.prompt_tokens ?? 0) > 0 && (
                          <span className="text-[hsl(var(--muted-foreground))]" title="Prompt tokens">
                            上下文 {formatTokens(ln.node.usage!.prompt_tokens!)}
                          </span>
                        )
                      : nextPromptMap.has(ln.node.id) && (() => {
                          const info = nextPromptMap.get(ln.node.id)!
                          return (
                            <span className="text-[hsl(var(--muted-foreground))]" title="下一轮 Prompt tokens">
                              上下文 {formatTokens(info.prompt)}
                              {info.diff !== 0 && (
                                <span className="text-[hsl(var(--swf-success))]">
                                  ({info.diff > 0 ? "+" : ""}{formatTokens(info.diff)})
                                </span>
                              )}
                            </span>
                          )
                        })()}
                  </span>
                </button>
              )
            })}
          </div>
        )}
      </div>

      {/* Detail dialog */}
      {selectedNode && (
        <NodeDetailDialog
          node={selectedNode}
          systemTokens={
            typeof data?.system_prompt_tokens === "number" && data.system_prompt_tokens >= 0
              ? data.system_prompt_tokens
              : 0
          }
          toolsTokens={
            typeof data?.tools_tokens === "number" && data.tools_tokens >= 0
              ? data.tools_tokens
              : 0
          }
          onClose={() => setSelectedNode(null)}
        />
      )}
    </div>
  )
}
