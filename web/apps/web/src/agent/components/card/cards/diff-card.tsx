import { useState } from "react"
import type { CardComponentProps } from "../../../lib/card-registry"
import { cn } from "../../../lib/utils"

interface DiffCardPayload {
  oldContent: string
  newContent: string
  oldTitle?: string
  newTitle?: string
  language?: string
}

/**
 * Simple line-level diff computation.
 * Returns an array of change entries with type and line content.
 */
interface DiffChange {
  type: "added" | "removed" | "unchanged"
  value: string
}

function computeDiff(oldText: string, newText: string): DiffChange[] {
  const oldLines = oldText.split("\n")
  const newLines = newText.split("\n")

  // LCS-based diff for reasonable-length inputs
  const m = oldLines.length
  const n = newLines.length

  // Build LCS table
  const dp: number[][] = Array.from({ length: m + 1 }, () => Array(n + 1).fill(0))
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      if (oldLines[i - 1] === newLines[j - 1]) {
        dp[i][j] = dp[i - 1][j - 1] + 1
      } else {
        dp[i][j] = Math.max(dp[i - 1][j], dp[i][j - 1])
      }
    }
  }

  // Backtrack to find changes
  const result: DiffChange[] = []
  let i = m
  let j = n
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && oldLines[i - 1] === newLines[j - 1]) {
      result.push({ type: "unchanged", value: oldLines[i - 1] })
      i--
      j--
    } else if (j > 0 && (i === 0 || dp[i][j - 1] >= dp[i - 1][j])) {
      result.push({ type: "added", value: newLines[j - 1] })
      j--
    } else if (i > 0) {
      result.push({ type: "removed", value: oldLines[i - 1] })
      i--
    }
  }

  result.reverse()
  return result
}

export function DiffCard({ card }: CardComponentProps) {
  const [splitView, setSplitView] = useState(true)

  const payload = card.payload as DiffCardPayload | undefined
  const {
    oldContent = "",
    newContent = "",
    oldTitle = "原始",
    newTitle = "修改",
  } = payload || {}

  const changes = computeDiff(oldContent, newContent)

  // Build side-by-side line arrays for split view
  const leftLines: Array<{ num: number | null; text: string; type: DiffChange["type"] }> = []
  const rightLines: Array<{ num: number | null; text: string; type: DiffChange["type"] }> = []

  let oldLineNum = 0
  let newLineNum = 0
  for (const change of changes) {
    if (change.type === "unchanged") {
      oldLineNum++
      newLineNum++
      leftLines.push({ num: oldLineNum, text: change.value, type: "unchanged" })
      rightLines.push({ num: newLineNum, text: change.value, type: "unchanged" })
    } else if (change.type === "removed") {
      oldLineNum++
      leftLines.push({ num: oldLineNum, text: change.value, type: "removed" })
      rightLines.push({ num: null, text: "", type: "unchanged" })
    } else {
      newLineNum++
      leftLines.push({ num: null, text: "", type: "unchanged" })
      rightLines.push({ num: newLineNum, text: change.value, type: "added" })
    }
  }

  return (
    <div className="rounded-lg border border-white/10 bg-white/5">
      {/* Header */}
      <div className="p-3 border-b border-white/10 flex items-center justify-between">
        <h3 className="font-semibold text-foreground">{card.title || "Diff Viewer"}</h3>
        <button
          type="button"
          onClick={() => setSplitView(!splitView)}
          className="px-3 py-1 text-sm rounded border border-white/10 text-secondary-foreground hover:bg-white/10 transition-colors"
        >
          {splitView ? "单栏对比" : "双栏对比"}
        </button>
      </div>

      <div className="overflow-auto">
        {splitView ? (
          /* Split (side-by-side) view */
          <div className="grid grid-cols-2 divide-x divide-white/10">
            {/* Left header */}
            <div className="px-3 py-1.5 text-xs font-semibold text-muted-foreground border-b border-white/10 bg-muted">
              {oldTitle}
            </div>
            <div className="px-3 py-1.5 text-xs font-semibold text-muted-foreground border-b border-white/10 bg-muted">
              {newTitle}
            </div>

            {/* Left column */}
            <pre className="p-0 font-mono text-xs leading-5 overflow-x-auto">
              {leftLines.map((line, i) => (
                <div
                  key={i}
                  className={cn(
                    "flex px-2",
                    line.type === "removed" && "bg-red-500/15",
                  )}
                >
                  <span className="w-8 shrink-0 text-right pr-2 select-none text-muted-foreground/60">
                    {line.num ?? ""}
                  </span>
                  <span
                    className={cn(
                      "flex-1 whitespace-pre",
                      line.type === "removed" && "text-red-400",
                      line.type === "unchanged" && "text-secondary-foreground",
                    )}
                  >
                    {line.type === "removed" ? `- ${line.text}` : `  ${line.text}`}
                  </span>
                </div>
              ))}
            </pre>

            {/* Right column */}
            <pre className="p-0 font-mono text-xs leading-5 overflow-x-auto">
              {rightLines.map((line, i) => (
                <div
                  key={i}
                  className={cn(
                    "flex px-2",
                    line.type === "added" && "bg-emerald-500/15",
                  )}
                >
                  <span className="w-8 shrink-0 text-right pr-2 select-none text-muted-foreground/60">
                    {line.num ?? ""}
                  </span>
                  <span
                    className={cn(
                      "flex-1 whitespace-pre",
                      line.type === "added" && "text-emerald-400",
                      line.type === "unchanged" && "text-secondary-foreground",
                    )}
                  >
                    {line.type === "added" ? `+ ${line.text}` : `  ${line.text}`}
                  </span>
                </div>
              ))}
            </pre>
          </div>
        ) : (
          /* Unified view */
          <pre className="p-0 font-mono text-xs leading-5 overflow-x-auto">
            {changes.map((change, i) => {
              const prefix = change.type === "added" ? "+ " : change.type === "removed" ? "- " : "  "
              return (
                <div
                  key={i}
                  className={cn(
                    "px-2",
                    change.type === "added" && "bg-emerald-500/15",
                    change.type === "removed" && "bg-red-500/15",
                  )}
                >
                  <span
                    className={cn(
                      "whitespace-pre",
                      change.type === "added" && "text-emerald-400",
                      change.type === "removed" && "text-red-400",
                      change.type === "unchanged" && "text-secondary-foreground",
                    )}
                  >
                    {prefix}
                    {change.value}
                  </span>
                </div>
              )
            })}
          </pre>
        )}
      </div>
    </div>
  )
}
