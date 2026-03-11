import { Workflow } from "lucide-react"
import type { ReactNode } from "react"
import { cn } from "../../../lib/utils"
import type { PlanNode } from "../types"

interface Props {
  root: PlanNode
  visibleDepth: number
}

export function PlanMindMap({ root, visibleDepth }: Props) {
  return (
    <div className="overflow-x-auto py-2">
      <MindMapSubtree node={root} visibleDepth={visibleDepth} isRoot />
    </div>
  )
}

function MindMapSubtree({
  node,
  visibleDepth,
  isRoot = false,
}: {
  node: PlanNode
  visibleDepth: number
  isRoot?: boolean
}) {
  if (node.depth > visibleDepth) return null

  const visibleChildren = node.children.filter((c) => c.depth <= visibleDepth)
  const hasChildren = visibleChildren.length > 0

  return (
    <div className="flex items-center">
      {/* Node bubble */}
      <div
        className={cn(
          "relative z-10 shrink-0 rounded-lg border px-3 py-1.5 text-sm font-medium whitespace-nowrap transition-all duration-300",
          "animate-[fade-in_0.3s_ease-out]",
          isRoot
            ? "border-[hsl(var(--primary))] bg-[hsl(var(--primary)/0.15)] text-[hsl(var(--primary))]"
            : node.skillRef
              ? "border-[hsl(var(--primary)/0.4)] bg-[hsl(var(--primary)/0.08)] text-[hsl(var(--foreground))]"
              : "border-[hsl(var(--border))] bg-[hsl(var(--card))] text-[hsl(var(--foreground))]",
        )}
      >
        <span className="flex items-center gap-1.5">
          {node.skillRef && <Workflow size={12} className="text-[hsl(var(--primary))]" />}
          {node.label}
        </span>
      </div>

      {/* Connector + Children */}
      {hasChildren && (
        <>
          {/* Horizontal line from node to vertical rail */}
          <div className="h-px w-6 shrink-0 bg-[hsl(var(--border))]" />

          <VerticalRail count={visibleChildren.length}>
            {visibleChildren.map((child) => (
              <div key={child.id} className="flex items-center">
                {/* Horizontal branch line */}
                <div className="h-px w-4 shrink-0 bg-[hsl(var(--border))]" />
                <MindMapSubtree node={child} visibleDepth={visibleDepth} />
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
