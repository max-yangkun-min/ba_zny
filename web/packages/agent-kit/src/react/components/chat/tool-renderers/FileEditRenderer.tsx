import { cn } from "../../../lib/utils"
import { extractToolFilePath, formatToolName } from "../display-utils"
import type { ToolRendererProps } from "./registry"
import {
  extractErrorMessage,
  getFileName,
  getStringValue,
  isPlainObject,
  parseJsonValue,
} from "./shared"

interface DiffLine {
  type: "added" | "removed" | "unchanged"
  value: string
  oldLine: number | null
  newLine: number | null
}

const MAX_DIFF_LINES = 200

function computeDiff(oldText: string, newText: string): DiffLine[] {
  const oldLines = oldText.split("\n")
  const newLines = newText.split("\n")

  if (oldLines.length > MAX_DIFF_LINES || newLines.length > MAX_DIFF_LINES) {
    return [
      ...oldLines.slice(0, MAX_DIFF_LINES).map((line, i) => ({
        type: "removed" as const,
        value: line,
        oldLine: i + 1,
        newLine: null,
      })),
      ...newLines.slice(0, MAX_DIFF_LINES).map((line, i) => ({
        type: "added" as const,
        value: line,
        oldLine: null,
        newLine: i + 1,
      })),
    ]
  }

  const rows = oldLines.length
  const cols = newLines.length
  const lcs: number[][] = Array.from({ length: rows + 1 }, () => Array(cols + 1).fill(0))

  for (let row = 1; row <= rows; row += 1) {
    for (let col = 1; col <= cols; col += 1) {
      lcs[row][col] =
        oldLines[row - 1] === newLines[col - 1]
          ? lcs[row - 1][col - 1] + 1
          : Math.max(lcs[row - 1][col], lcs[row][col - 1])
    }
  }

  const diff: Array<Omit<DiffLine, "oldLine" | "newLine">> = []
  let row = rows
  let col = cols

  while (row > 0 || col > 0) {
    if (row > 0 && col > 0 && oldLines[row - 1] === newLines[col - 1]) {
      diff.push({ type: "unchanged", value: oldLines[row - 1] })
      row -= 1
      col -= 1
      continue
    }

    if (col > 0 && (row === 0 || lcs[row][col - 1] >= lcs[row - 1][col])) {
      diff.push({ type: "added", value: newLines[col - 1] })
      col -= 1
      continue
    }

    if (row > 0) {
      diff.push({ type: "removed", value: oldLines[row - 1] })
      row -= 1
    }
  }

  const numbered: DiffLine[] = []
  let oldLine = 0
  let newLine = 0

  for (const line of diff.reverse()) {
    if (line.type === "unchanged") {
      oldLine += 1
      newLine += 1
      numbered.push({ ...line, oldLine, newLine })
      continue
    }

    if (line.type === "removed") {
      oldLine += 1
      numbered.push({ ...line, oldLine, newLine: null })
      continue
    }

    newLine += 1
    numbered.push({ ...line, oldLine: null, newLine })
  }

  return numbered
}

function buildWritePreview(content: string): DiffLine[] {
  return content.split("\n").map((line, index) => ({
    type: "added",
    value: line,
    oldLine: null,
    newLine: index + 1,
  }))
}

function buildEditPreview(args: Record<string, unknown> | null): DiffLine[] {
  const edits = Array.isArray(args?.edits) ? args.edits : null
  if (edits) {
    return edits.flatMap((rawEdit, index) => {
      if (!isPlainObject(rawEdit)) {
        return []
      }
      const oldText = getStringValue(rawEdit, "old_text") ?? ""
      const newText = getStringValue(rawEdit, "new_text") ?? ""
      const lines = computeDiff(oldText, newText)
      return index === 0
        ? lines
        : [
            { type: "unchanged", value: "", oldLine: null, newLine: null },
            ...lines,
          ]
    })
  }

  const oldString = getStringValue(args, "old_string") ?? ""
  const newString = getStringValue(args, "new_string") ?? ""
  return computeDiff(oldString, newString)
}

function extractChecksum(result?: unknown): string | null {
  const text = typeof result === "string" ? result : null
  const match = text?.match(/\[checksum:\s*([^\]]+)\]/)
  return match?.[1]?.trim() ?? null
}

export function FileEditRenderer({ toolCall }: ToolRendererProps) {
  const argsValue = parseJsonValue(toolCall.arguments)
  const args = isPlainObject(argsValue) ? argsValue : null
  const normalizedName = formatToolName(toolCall.name)
  const filePath = extractToolFilePath(toolCall)
  const fileName = getFileName(filePath)
  const errorMessage = extractErrorMessage(toolCall.result)
  const checksum = extractChecksum(toolCall.result)
  const description = getStringValue(args, "description")

  const writeContent = getStringValue(args, "content") ?? ""
  const diffLines =
    normalizedName === "Write" ? buildWritePreview(writeContent) : buildEditPreview(args)
  const resultStr = typeof toolCall.result === "string" ? toolCall.result : null
  const summaryText = resultStr?.trim() && !errorMessage ? resultStr.trim() : null

  return (
    <div className="space-y-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="text-[10px] uppercase tracking-[0.16em] text-[hsl(var(--muted-foreground))]">
            {normalizedName === "Write" ? "写入文件" : "编辑文件"}
          </div>
          <div className="truncate font-mono text-[11px] text-[hsl(var(--foreground))]">
            {filePath ?? fileName}
          </div>
        </div>
        {checksum ? (
          <span className="rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--muted))] px-2 py-0.5 font-mono text-[10px] text-[hsl(var(--muted-foreground))]">
            {checksum}
          </span>
        ) : null}
      </div>

      {description ? (
        <div className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--muted))]/35 px-3 py-2 text-[11px] text-[hsl(var(--muted-foreground))]">
          {description}
        </div>
      ) : null}

      {errorMessage ? (
        <div className="rounded-lg border border-red-500/30 bg-red-500/8 px-3 py-2 text-[11px] text-red-300">
          {errorMessage}
        </div>
      ) : null}

      <div className="overflow-hidden rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--muted))]/20">
        <div className="border-b border-[hsl(var(--border))] px-3 py-2 text-[10px] uppercase tracking-[0.16em] text-[hsl(var(--muted-foreground))]">
          {normalizedName === "Write" ? "内容预览" : "变更预览"}
        </div>
        <pre className="max-h-[320px] overflow-auto p-0 font-mono text-[11px] leading-5">
          {diffLines.length > 0 ? (
            diffLines.map((line, index) => {
              const prefix =
                line.type === "added" ? "+ " : line.type === "removed" ? "- " : "  "

              return (
                <div
                  key={`${line.type}-${line.oldLine}-${line.newLine}-${index}`}
                  className={cn(
                    "grid grid-cols-[3rem_3rem_minmax(0,1fr)] gap-0 px-3",
                    line.type === "added" && "bg-emerald-500/10 text-emerald-200",
                    line.type === "removed" && "bg-red-500/10 text-red-200",
                    line.type === "unchanged" && "text-[hsl(var(--foreground))]",
                  )}
                >
                  <span className="select-none py-0.5 text-right text-[10px] text-[hsl(var(--muted-foreground))]">
                    {line.oldLine ?? ""}
                  </span>
                  <span className="select-none py-0.5 text-right text-[10px] text-[hsl(var(--muted-foreground))]">
                    {line.newLine ?? ""}
                  </span>
                  <span className="min-w-0 whitespace-pre-wrap break-words py-0.5">
                    {prefix}
                    {line.value}
                  </span>
                </div>
              )
            })
          ) : (
            <div className="px-3 py-4 text-[11px] text-[hsl(var(--muted-foreground))]">
              未检测到可预览的变更。
            </div>
          )}
        </pre>
      </div>

      {summaryText ? (
        <div className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--muted))]/35 px-3 py-2 text-[11px] text-[hsl(var(--muted-foreground))]">
          {summaryText}
        </div>
      ) : null}
    </div>
  )
}
