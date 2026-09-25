import { ChevronRight, Workflow } from "lucide-react"
import type { ReactNode } from "react"
import { cn } from "@/lib/utils"
import type { PlanNode } from "@blade-hq/agent-react/internal"
import { PlanStatusIcon } from "./PlanStatusIcon"

interface Props {
  root: PlanNode
  expandedIds: Set<string>
  onToggle: (id: string) => void
}

export function PlanMindMap({ root, expandedIds, onToggle }: Props) {
  return (
    <div className="overflow-x-auto py-2">
      <MindMapSubtree node={root} expandedIds={expandedIds} onToggle={onToggle} isRoot />
    </div>
  )
}

function MindMapSubtree({
  node,
  expandedIds,
  onToggle,
  isRoot = false,
}: {
  node: PlanNode
  expandedIds: Set<string>
  onToggle: (id: string) => void
  isRoot?: boolean
}) {
  const children = node.children ?? []
  const hasChildren = children.length > 0
  const isExpanded = expandedIds.has(node.id)
  const visibleChildren = hasChildren && isExpanded ? children : []

  return (
    <div className="flex items-center">
      {/* Node bubble */}
      <div
        role={hasChildren ? "button" : undefined}
        tabIndex={hasChildren ? 0 : undefined}
        aria-expanded={hasChildren ? isExpanded : undefined}
        onClick={hasChildren ? () => onToggle(node.id) : undefined}
        onKeyDown={
          hasChildren
            ? (e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault()
                  onToggle(node.id)
                }
              }
            : undefined
        }
        className={cn(
          "relative z-10 shrink-0 rounded-lg border px-3 py-1.5 text-sm font-medium whitespace-nowrap select-none",
          hasChildren && "cursor-pointer",
          isRoot
            ? "border-[hsl(var(--primary))] bg-[hsl(var(--primary)/0.15)] text-[hsl(var(--primary))]"
            : node.skillRef
              ? "border-[hsl(var(--primary)/0.4)] bg-[hsl(var(--primary)/0.08)] text-[hsl(var(--foreground))]"
              : "border-[hsl(var(--border))] bg-[hsl(var(--card))] text-[hsl(var(--foreground))]",
        )}
      >
        <span className="flex items-center gap-1.5">
          <PlanStatusIcon status={node.status} size={14} />
          {node.skillRef && <Workflow size={12} className="text-[hsl(var(--primary))]" />}
          {node.label}
          {hasChildren && (
            <ChevronRight
              size={14}
              className={cn(
                "text-[hsl(var(--muted-foreground))] transition-transform duration-150",
                isExpanded && "rotate-90",
              )}
            />
          )}
          {hasChildren && !isExpanded && (
            <span className="ml-0.5 rounded-full bg-[hsl(var(--muted))] px-1.5 py-px text-[10px] text-[hsl(var(--muted-foreground))]">
              +{children.length}
            </span>
          )}
        </span>
      </div>

      {/* Connector + Children */}
      {visibleChildren.length > 0 && (
        <>
          {/* Horizontal line from node to vertical rail */}
          <div className="h-px w-6 shrink-0 bg-[hsl(var(--border))]" />

          <VerticalRail count={visibleChildren.length}>
            {visibleChildren.map((child) => (
              <div key={child.id} className="flex items-center">
                {/* Horizontal branch line */}
                <div className="h-px w-4 shrink-0 bg-[hsl(var(--border))]" />
                <MindMapSubtree node={child} expandedIds={expandedIds} onToggle={onToggle} />
              </div>
            ))}
          </VerticalRail>
        </>
      )}
    </div>
  )
}

/**
 * Draws a vertical rail from the center of the first child to the center
 * of the last child. Uses absolute-positioned segments per row:
 *   - first: top 50% → bottom 0
 *   - middle: top 0 → bottom 0
 *   - last: top 0 → bottom 50%
 */
function VerticalRail({ count, children }: { count: number; children: ReactNode[] }) {
  if (count <= 1) {
    return <div className="flex flex-col">{children}</div>
  }

  return (
    <div className="flex flex-col">
      {children.map((child, i) => (
        <div key={i} className={cn("relative", i > 0 && "pt-1.5")}>
          <div
            className="absolute left-0 w-px bg-[hsl(var(--border))]"
            style={{
              top: i === 0 ? "50%" : 0,
              bottom: i === count - 1 ? "50%" : 0,
            }}
          />
          {child}
        </div>
      ))}
    </div>
  )
}
