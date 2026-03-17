import { CheckSquare, ChevronRight, GitBranch, List, Workflow } from "lucide-react"
import { useCallback, useEffect, useMemo, useState } from "react"
import { cn } from "../../../lib/utils"
import type { PlanNode, PlanVariant } from "../types"
import { PlanMindMap } from "./PlanMindMap"

type ViewMode = "mindmap" | "tree"

/** Collect node ids up to (and including) a given depth. */
function collectIdsToDepth(node: PlanNode, maxDepth: number, out: Set<string>) {
  if (node.depth > maxDepth) return
  out.add(node.id)
  for (const child of node.children) collectIdsToDepth(child, maxDepth, out)
}

interface Props {
  variants: PlanVariant[]
  active: boolean
}

export function PlanTree({ variants, active }: Props) {
  const [activeVariant, setActiveVariant] = useState(0)
  const [viewMode, setViewMode] = useState<ViewMode>("mindmap")

  const clampedIndex = Math.min(activeVariant, variants.length - 1)
  const variant = variants[clampedIndex]

  // Compute default expanded set: root + depth-1 children
  const defaultExpanded = useMemo(() => {
    if (!variant) return new Set<string>()
    const ids = new Set<string>()
    collectIdsToDepth(variant.root, 1, ids)
    return ids
  }, [variant])

  const [expandedIds, setExpandedIds] = useState<Set<string>>(defaultExpanded)

  // Reset expansion state when the tree root changes (new plan parse or variant switch)
  useEffect(() => {
    setExpandedIds(defaultExpanded)
  }, [defaultExpanded])

  const toggle = useCallback((id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])

  if (!variant) return null

  return (
    <div className={cn(!active && "pointer-events-none opacity-0")}>
      <div className="flex flex-col gap-3">
        <div className="flex items-center justify-between">
          {variants.length > 1 ? (
            <div className="flex gap-1.5">
              {variants.map((v, i) => (
                <button
                  key={v.name}
                  type="button"
                  onClick={() => setActiveVariant(Math.min(i, variants.length - 1))}
                  className={cn(
                    "rounded-lg px-3.5 py-2 text-sm font-medium transition-colors",
                    i === clampedIndex
                      ? "bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))]"
                      : "bg-[hsl(var(--muted))] text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))]",
                  )}
                >
                  {v.name}
                </button>
              ))}
            </div>
          ) : (
            <div />
          )}

          <div className="flex items-center gap-0.5 rounded-lg border border-[hsl(var(--border))] p-0.5">
            <button
              type="button"
              onClick={() => setViewMode("mindmap")}
              className={cn(
                "rounded-md p-1.5 transition-colors",
                viewMode === "mindmap"
                  ? "bg-[hsl(var(--accent))] text-[hsl(var(--foreground))]"
                  : "text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]",
              )}
              title="思维导图"
            >
              <GitBranch size={14} />
            </button>
            <button
              type="button"
              onClick={() => setViewMode("tree")}
              className={cn(
                "rounded-md p-1.5 transition-colors",
                viewMode === "tree"
                  ? "bg-[hsl(var(--accent))] text-[hsl(var(--foreground))]"
                  : "text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]",
              )}
              title="列表视图"
            >
              <List size={14} />
            </button>
          </div>
        </div>

        <div className="rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card)/0.5)] px-3 py-3">
          {viewMode === "mindmap" ? (
            <PlanMindMap root={variant.root} expandedIds={expandedIds} onToggle={toggle} />
          ) : (
            <TreeNode node={variant.root} />
          )}
        </div>

        {variant.notes.length > 0 && (
          <div className="rounded-xl border border-[hsl(var(--border)/0.5)] bg-[hsl(var(--card)/0.5)] px-4 py-3 text-sm text-[hsl(var(--muted-foreground))]">
            {variant.notes.map((note, i) => (
              <p key={i} className="py-0.5">
                <span className="mr-1.5 text-[hsl(var(--primary)/0.6)]">{i + 1}.</span>
                {note}
              </p>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

function TreeNode({ node }: { node: PlanNode }) {
  const hasChildren = node.children.length > 0

  return (
    <div>
      <div
        className="group flex min-w-0 items-center gap-2 rounded-md px-2 py-2 hover:bg-[hsl(var(--accent)/0.5)]"
        style={{ paddingLeft: `${node.depth * 24 + 10}px` }}
      >
        {hasChildren ? (
          <ChevronRight
            size={16}
            className="shrink-0 rotate-90 text-[hsl(var(--muted-foreground)/0.6)]"
          />
        ) : (
          <span className="w-4 shrink-0" />
        )}

        {node.skillRef ? (
          <Workflow size={15} className="shrink-0 text-[hsl(var(--primary))]" />
        ) : (
          <CheckSquare size={15} className="shrink-0 text-[hsl(var(--muted-foreground))]" />
        )}

        <span className="min-w-0 flex-1 truncate text-[15px] font-medium text-[hsl(var(--foreground))]">
          {node.label}
        </span>

        {node.skillRef && (
          <span className="ml-auto max-w-[160px] shrink-0 truncate rounded bg-[hsl(var(--primary)/0.1)] px-2 py-0.5 text-sm font-medium text-[hsl(var(--primary)/0.8)]">
            {node.skillRef}
          </span>
        )}
      </div>

      {hasChildren && (
        <div className="relative">
          <div
            className="absolute bottom-1 top-0 w-px bg-[hsl(var(--border)/0.4)]"
            style={{ left: `${node.depth * 24 + 18}px` }}
          />
          {node.children.map((child) => (
            <TreeNode key={child.id} node={child} />
          ))}
        </div>
      )}
    </div>
  )
}
