import type { CardComponentProps } from "../../../lib/card-registry"
import { ChevronDown, ChevronRight, FileEdit } from "lucide-react"
import { useState } from "react"

interface PatchStats {
  additions: number
  deletions: number
}

interface PatchData {
  filePath: string
  unifiedDiff: string
  stats: PatchStats
}

interface PatchCardPayload {
  filePath: string
  unifiedDiff: string
  stats: PatchStats
  patches?: PatchData[]
}

function getDiffLineClassName(line: string): string {
  if (line.startsWith("+") && !line.startsWith("+++")) {
    return "bg-green-900/30 text-green-200"
  }
  if (line.startsWith("-") && !line.startsWith("---")) {
    return "bg-red-900/30 text-red-200"
  }
  if (line.startsWith("@@")) {
    return "text-blue-400 bg-blue-900/20"
  }
  if (line.startsWith("---") || line.startsWith("+++")) {
    return "font-semibold text-[hsl(var(--muted-foreground))]"
  }
  return "text-[hsl(var(--muted-foreground))]"
}

function getDisplayFileName(filePath: string): string {
  const parts = filePath.split("/")
  return parts[parts.length - 1] || filePath
}

function SinglePatch({
  patch,
  defaultExpanded = false,
}: {
  patch: PatchData
  defaultExpanded?: boolean
}) {
  const [isExpanded, setIsExpanded] = useState(defaultExpanded)

  return (
    <div className="my-2 overflow-hidden rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))]">
      <button
        type="button"
        onClick={() => setIsExpanded(!isExpanded)}
        className="flex w-full items-center justify-between px-3 py-2 hover:bg-[hsl(var(--muted))]/50"
      >
        <div className="flex items-center gap-2">
          <FileEdit className="h-4 w-4 text-[hsl(var(--muted-foreground))]" />
          <span className="text-sm font-medium">{getDisplayFileName(patch.filePath)}</span>
          <span className="text-xs text-[hsl(var(--muted-foreground))]">
            ({patch.filePath})
          </span>
        </div>
        <div className="flex items-center gap-2">
          <span className="text-xs">
            <span className="font-medium text-green-400">+{patch.stats.additions}</span>
            {" / "}
            <span className="font-medium text-red-400">-{patch.stats.deletions}</span>
          </span>
          {isExpanded ? (
            <ChevronDown className="h-4 w-4" />
          ) : (
            <ChevronRight className="h-4 w-4" />
          )}
        </div>
      </button>
      {isExpanded && (
        <div className="max-h-80 overflow-auto">
          <pre className="overflow-x-auto whitespace-pre bg-[hsl(var(--muted))]/30 p-3 font-mono text-xs">
            {patch.unifiedDiff.split("\n").map((line, lineIndex) => (
              <div key={lineIndex} className={getDiffLineClassName(line)}>
                {line}
              </div>
            ))}
          </pre>
        </div>
      )}
    </div>
  )
}

export function PatchCard({ card }: CardComponentProps) {
  const payload = card.payload as PatchCardPayload | undefined

  if (!payload) {
    return (
      <div className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4">
        <p className="text-[hsl(var(--muted-foreground))]">无补丁数据</p>
      </div>
    )
  }

  // Support both single patch and multiple patches
  const patches: PatchData[] = payload.patches || [
    {
      filePath: payload.filePath,
      unifiedDiff: payload.unifiedDiff,
      stats: payload.stats,
    },
  ]

  return (
    <div className="space-y-2">
      {patches.map((patch, index) => (
        <SinglePatch key={`${patch.filePath}-${index}`} patch={patch} />
      ))}
    </div>
  )
}

export function PatchAttachments({ patches }: { patches: PatchData[] }) {
  if (!patches || patches.length === 0) return null

  return (
    <div className="space-y-2">
      {patches.map((patch, index) => (
        <SinglePatch key={`${patch.filePath}-${index}`} patch={patch} />
      ))}
    </div>
  )
}
