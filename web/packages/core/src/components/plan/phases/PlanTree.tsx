import { CheckSquare, ChevronRight, GitBranch, List, Workflow } from "lucide-react"
import { useState } from "react"
import { cn } from "../../../lib/utils"
import type { PlanNode, PlanVariant } from "../types"
import { PlanMindMap } from "./PlanMindMap"

type ViewMode = "mindmap" | "tree"

interface Props {
  variants: PlanVariant[]
  visibleDepth: number
  active: boolean
}

export function PlanTree({ variants, visibleDepth, active }: Props) {
  const [activeVariant, setActiveVariant] = useState(0)
  const [viewMode, setViewMode] = useState<ViewMode>("mindmap")

  // Clamp to valid range when variants change
  const clampedIndex = Math.min(activeVariant, variants.length - 1)
  const variant = variants[clampedIndex]
  if (!variant) return null

  return (
    <div
      className={cn(
        "flex flex-col gap-3 transition-opacity duration-500",
        active ? "opacity-100" : "pointer-events-none opacity-0",
      )}
    >
      {/* Header: variant tabs + view mode toggle */}
      <div className="flex items-center justify-between">
        {/* Variant tabs */}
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

        {/* View mode toggle */}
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

      {/* Plan content */}
      <div className="rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card)/0.5)] px-3 py-3">
        {viewMode === "mindmap" ? (
          <PlanMindMap root={variant.root} visibleDepth={visibleDepth} />
        ) : (
          <TreeNode node={variant.root} visibleDepth={visibleDepth} />
        )}
      </div>

      {/* Notes – show once the root's direct children are visible */}
      {variant.notes.length > 0 && visibleDepth >= 1 && (
        <div className="rounded-xl border border-[hsl(var(--border)/0.5)] bg-[hsl(var(--card)/0.5)] px-4 py-3 text-sm text-[hsl(var(--muted-foreground))] plan-fade-in">
          {variant.notes.map((note, i) => (
            <p key={i} className="py-0.5">
              <span className="mr-1.5 text-[hsl(var(--primary)/0.6)]">{i + 1}.</span>
              {note}
            </p>
          ))}
        </div>
      )}
    </div>
  )
}

function TreeNode({ node, visibleDepth }: { node: PlanNode; visibleDepth: number }) {
  const visible = node.depth <= visibleDepth
  const hasChildren = node.children.length > 0

  // Don't render nodes beyond visible depth (skip entire hidden subtrees)
  if (!visible) return null

  return (
    <div
      className="animate-[fade-in_0.3s_ease-out]"
      style={{ animationDelay: `${node.depth * 120}ms` }}
    >
      {/* Node row */}
      <div
        className="group flex min-w-0 items-center gap-2 rounded-md px-2 py-2 hover:bg-[hsl(var(--accent)/0.5)]"
        style={{ paddingLeft: `${node.depth * 24 + 10}px` }}
      >
        {/* Chevron or spacer */}
        {hasChildren ? (
          <ChevronRight
            size={16}
            className="shrink-0 rotate-90 text-[hsl(var(--muted-foreground)/0.6)] transition-transform"
          />
        ) : (
          <span className="w-4 shrink-0" />
        )}

        {/* Icon */}
        {node.skillRef ? (
          <Workflow size={15} className="shrink-0 text-[hsl(var(--primary))]" />
        ) : (
          <CheckSquare size={15} className="shrink-0 text-[hsl(var(--muted-foreground))]" />
        )}

        {/* Label */}
        <span className="min-w-0 flex-1 truncate text-[15px] font-medium text-[hsl(var(--foreground))]">
          {node.label}
        </span>

        {/* Skill badge */}
        {node.skillRef && (
          <span className="ml-auto max-w-[160px] shrink-0 truncate rounded bg-[hsl(var(--primary)/0.1)] px-2 py-0.5 text-sm font-medium text-[hsl(var(--primary)/0.8)]">
            {node.skillRef}
          </span>
        )}
      </div>

      {/* Children */}
      {hasChildren && (
        <div className="relative">
          {/* Indent guide line */}
          <div
            className="absolute bottom-1 top-0 w-px bg-[hsl(var(--border)/0.4)]"
            style={{ left: `${node.depth * 24 + 18}px` }}
          />
          {node.children.map((child) => (
            <TreeNode key={child.id} node={child} visibleDepth={visibleDepth} />
          ))}
        </div>
      )}
    </div>
  )
}
