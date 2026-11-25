import { useLayoutEffect, useRef } from "react"
import { cn } from "../../lib/utils"
import { extractToolFilePath, formatToolName } from "../display-utils"
import type { ToolRendererProps } from "./registry"
import {
  extractErrorMessage,
  getFileName,
  getStringValue,
  isPlainObject,
  parseJsonValue,
} from "./shared"
import {
  scrollWritePreviewToLatest,
  shouldFollowWritePreview,
} from "./write-preview-scroll"

interface DiffLine {
  type: "added" | "removed" | "unchanged"
  value: string
  line: number | null
}

const MAX_DIFF_LINES = 200
const FILE_PATH_FIELDS = ["file_path", "path"] as const
const PATH_SEPARATOR = String.raw`[/\\]`
const PATH_WORD = String.raw`(?:[^\s/\\:："'“”‘’<>,，。；;!?！？()[\]{}=]|['’](?=[^\s/\\:："'“”‘’]))+`
const PATH_PART = `${PATH_WORD}(?:[ \\t]+${PATH_WORD})*`
const ERROR_PATH = new RegExp(
  [
    String.raw`(^|[\s:："'“”‘’<>,，。；;!?！？()[\]{}=])`,
    // Keep the syscall name when its argument is a relative path with spaces.
    String.raw`((?:(?:open|stat|lstat|mkdir|remove|unlink|rename|readlink)[ \t]+)?)`,
    `((?:(?:[A-Za-z]:|~)?${PATH_SEPARATOR}{1,2}(?:${PATH_PART}${PATH_SEPARATOR})*|(?:${PATH_PART}${PATH_SEPARATOR})+)${PATH_PART})`,
  ].join(""),
  "g",
)

function hideErrorPathDirectories(message: string): string {
  return message.replace(ERROR_PATH, (_match, boundary, action, path) =>
    `${boundary}${action}${getFileName(path)}`,
  )
}

function computeDiff(oldText: string, newText: string): DiffLine[] {
  const oldLines = oldText.split("\n")
  const newLines = newText.split("\n")

  if (oldLines.length > MAX_DIFF_LINES || newLines.length > MAX_DIFF_LINES) {
    return [
      ...oldLines.slice(0, MAX_DIFF_LINES).map((line) => ({
        type: "removed" as const,
        value: line,
        line: null,
      })),
      ...newLines.slice(0, MAX_DIFF_LINES).map((line, i) => ({
        type: "added" as const,
        value: line,
        line: i + 1,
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

  const diff: Array<Omit<DiffLine, "line">> = []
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
  let lineNumber = 0

  for (const line of diff.reverse()) {
    if (line.type === "removed") {
      numbered.push({ ...line, line: null })
      continue
    }

    lineNumber += 1
    numbered.push({ ...line, line: lineNumber })
  }

  return numbered
}

function buildWritePreview(content: string): DiffLine[] {
  return content.split("\n").map((line, index) => ({
    type: "added",
    value: line,
    line: index + 1,
  }))
}

function buildEditPreview(args: Record<string, unknown> | null, rawArguments: string): DiffLine[] {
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
            { type: "unchanged", value: "", line: null },
            ...lines,
          ]
    })
  }

  const oldString = getStringValue(args, "old_string") ?? ""
  const newString = getStringValue(args, "new_string") ?? ""
  if (!oldString && !newString && !args) {
    return buildPartialEditPreview(rawArguments)
  }
  return computeDiff(oldString, newString)
}

function buildPartialEditPreview(rawArguments: string): DiffLine[] {
  const oldValues = extractAllJsonStringFieldPartials(rawArguments, "old_text")
  const newValues = extractAllJsonStringFieldPartials(rawArguments, "new_text")
  if (!oldValues.length && !newValues.length) return []
  const rows: DiffLine[] = []
  for (let index = 0; index < Math.max(oldValues.length, newValues.length); index += 1) {
    if (index > 0) {
      rows.push({ type: "unchanged", value: "", line: null })
    }
    const oldText = oldValues[index] ?? ""
    const newText = newValues[index] ?? ""
    rows.push(...computeDiff(oldText, newText))
  }
  return rows
}

function extractChecksum(result?: unknown): string | null {
  const text = typeof result === "string" ? result : null
  const match = text?.match(/\[checksum:\s*([^\]]+)\]/)
  return match?.[1]?.trim() ?? null
}

function getRawStringValue(data: Record<string, unknown> | null, key: string): string | null {
  const value = data?.[key]
  return typeof value === "string" ? value : null
}

function extractJsonStringFieldPartial(raw: string, names: readonly string[]): string {
  for (const name of names) {
    const values = extractAllJsonStringFieldPartials(raw, name)
    if (values.length > 0) return values[values.length - 1] ?? ""
  }
  return ""
}

function extractAllJsonStringFieldPartials(raw: string, name: string): string[] {
  return extractAllJsonStringFields(raw, name, false)
}

function extractAllJsonStringFields(raw: string, name: string, requireClosed: boolean): string[] {
  const marker = `"${name}"`
  const values: string[] = []
  let searchFrom = 0
  while (true) {
    const markerIndex = raw.indexOf(marker, searchFrom)
    if (markerIndex < 0) return values
    const colonIndex = raw.indexOf(":", markerIndex + marker.length)
    if (colonIndex < 0) return values
    const quoteIndex = raw.indexOf('"', colonIndex + 1)
    if (quoteIndex < 0) return values
    const { value, closed } = readJsonString(raw, quoteIndex + 1)
    if (closed || !requireClosed) {
      values.push(value)
    }
    searchFrom = quoteIndex + 1
  }
}

function readJsonString(raw: string, start: number): { value: string; closed: boolean } {
  const chars: string[] = []
  let index = start
  while (index < raw.length) {
    const char = raw[index]
    if (char === '"') {
      return { value: chars.join(""), closed: true }
    }
    if (char !== "\\") {
      chars.push(char)
      index += 1
      continue
    }
    if (index + 1 >= raw.length) {
      return { value: chars.join(""), closed: false }
    }
    const escaped = raw[index + 1]
    if (escaped === "n") {
      chars.push("\n")
    } else if (escaped === "r") {
      chars.push("\r")
    } else if (escaped === "t") {
      chars.push("\t")
    } else if (escaped === '"' || escaped === "\\" || escaped === "/") {
      chars.push(escaped)
    } else if (escaped === "u" && index + 5 < raw.length) {
      const code = raw.slice(index + 2, index + 6)
      const parsed = Number.parseInt(code, 16)
      if (Number.isFinite(parsed)) {
        chars.push(String.fromCharCode(parsed))
      }
      index += 4
    } else {
      chars.push(escaped ?? "")
    }
    index += 2
  }
  return { value: chars.join(""), closed: false }
}

export function FileEditRenderer({ toolCall }: ToolRendererProps) {
  const previewRef = useRef<HTMLPreElement | null>(null)
  const rawArguments = toolCall.arguments ?? ""
  const argsValue = parseJsonValue(toolCall.arguments)
  const args = isPlainObject(argsValue) ? argsValue : null
  const normalizedName = formatToolName(toolCall.name)
  const partialFilePath = extractJsonStringFieldPartial(rawArguments, FILE_PATH_FIELDS)
  const filePath = extractToolFilePath(toolCall) ?? partialFilePath
  const fileName = getFileName(filePath)
  const errorMessage = extractErrorMessage(toolCall.result)
  const displayErrorMessage = errorMessage
    ? hideErrorPathDirectories(errorMessage)
    : toolCall.status === "error" ? "文件操作失败" : null
  const checksum = extractChecksum(toolCall.result)
  const description =
    getStringValue(args, "description") ??
    extractJsonStringFieldPartial(rawArguments, ["description"])

  const writeContent =
    getRawStringValue(args, "content") ??
    extractJsonStringFieldPartial(rawArguments, ["content"])
  const diffLines =
    normalizedName === "Write"
      ? buildWritePreview(writeContent)
      : buildEditPreview(args, rawArguments)
  const resultStr = typeof toolCall.result === "string" ? toolCall.result : null
  const summaryText = resultStr?.trim() && !errorMessage ? resultStr.trim() : null
  const displaySummaryText = summaryText && toolCall.status !== "error" && toolCall.status !== "cancelled"
    ? normalizedName === "Write" ? "文件已写入" : "文件已更新"
    : null
  const followLatest = shouldFollowWritePreview(normalizedName, toolCall.status)

  useLayoutEffect(() => {
    const preview = previewRef.current
    if (!preview || !followLatest || writeContent.length === 0) return
    scrollWritePreviewToLatest(preview)
  }, [followLatest, writeContent])

  return (
    <div className="space-y-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="text-[10px] uppercase tracking-[0.16em] text-[hsl(var(--muted-foreground))]">
            {normalizedName === "Write" ? "写入文件" : "编辑文件"}
          </div>
          <div className="truncate font-mono text-[11px] text-[hsl(var(--foreground))]">
            {fileName}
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

      {displayErrorMessage ? (
        <div className="rounded-lg border border-[hsl(var(--swf-danger)/0.3)] bg-[hsl(var(--swf-danger-soft))] px-3 py-2 text-[11px] text-[hsl(var(--swf-danger))]">
          {displayErrorMessage}
        </div>
      ) : null}

      <div className="file-edit-preview overflow-hidden rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--muted))]/20">
        <div className="border-b border-[hsl(var(--border))] px-3 py-2 text-[10px] uppercase tracking-[0.16em] text-[hsl(var(--muted-foreground))]">
          {normalizedName === "Write" ? "内容预览" : "变更预览"}
        </div>
        <pre
          ref={previewRef}
          className="max-h-[320px] overflow-auto p-0 font-mono text-[11px] leading-5"
        >
          {diffLines.length > 0 ? (
            diffLines.map((line, index) => {
              const prefix =
                line.type === "added" ? "+ " : line.type === "removed" ? "- " : "  "

              return (
                <div
                  key={`${line.type}-${line.line}-${index}`}
                  className={cn(
                    "grid grid-cols-[2.25rem_minmax(0,1fr)] gap-0 px-2",
                    line.type === "added" && "bg-[hsl(var(--swf-success-soft))] text-[hsl(var(--swf-success))]",
                    line.type === "removed" && "bg-[hsl(var(--swf-danger-soft))] text-[hsl(var(--swf-danger))]",
                    line.type === "unchanged" && "text-[hsl(var(--foreground))]",
                  )}
                >
                  <span className="select-none py-0.5 text-right text-[10px] text-[hsl(var(--muted-foreground))]">
                    {line.line ?? ""}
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

      {displaySummaryText ? (
        <div className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--muted))]/35 px-3 py-2 text-[11px] text-[hsl(var(--muted-foreground))]">
          {displaySummaryText}
        </div>
      ) : null}
    </div>
  )
}
