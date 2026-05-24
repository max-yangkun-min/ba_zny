import { ClipboardList, Flag, GitBranch, GitFork, GitMerge, Play, RefreshCw } from "lucide-react"
import type { DragEvent } from "react"
import { ALL_NODE_TYPES, NODE_TYPE_LABELS, type DagNodeType } from "./nodes"

const ICONS: Record<DagNodeType, typeof ClipboardList> = {
  start: Play,
  end: Flag,
  task: ClipboardList,
  parallel: GitBranch,
  join: GitMerge,
  if: GitFork,
  while: RefreshCw,
}

const COLORS: Record<DagNodeType, string> = {
  start: "text-emerald-600",
  end: "text-red-500",
  task: "text-blue-500",
  parallel: "text-green-600",
  join: "text-gray-500",
  if: "text-amber-600",
  while: "text-purple-600",
}

function onDragStart(event: DragEvent, nodeType: DagNodeType) {
  event.dataTransfer.setData("application/dagNodeType", nodeType)
  event.dataTransfer.effectAllowed = "move"
}

interface NodeToolbarProps {
  editable: boolean
}

export function NodeToolbar({ editable }: NodeToolbarProps) {
  return (
    <div className="flex w-14 shrink-0 flex-col items-center gap-1 border-r border-[hsl(var(--border))] bg-[hsl(var(--card))] py-2">
      {ALL_NODE_TYPES.map((type) => {
        const Icon = ICONS[type]
        return (
          <button
            key={type}
            type="button"
            draggable={editable}
            onDragStart={(e) => onDragStart(e, type)}
            disabled={!editable}
            className="flex w-11 flex-col items-center gap-0.5 rounded-md px-1 py-1.5 text-[10px] text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--muted))] disabled:cursor-not-allowed disabled:opacity-40"
            title={NODE_TYPE_LABELS[type]}
          >
            <Icon size={16} className={COLORS[type]} />
            <span>{NODE_TYPE_LABELS[type]}</span>
          </button>
        )
      })}
    </div>
  )
}
