import { useMemo, useState } from "react"
import { Diff, Hunk, parseDiff } from "react-diff-view"
import "react-diff-view/style/index.css"
import type { DiffAttachmentProps } from "../types"
import { Chip } from "./Chip"

function getFileName(filePath: string) {
  return filePath.split("/").pop() || filePath
}

const INFO_TEXT =
  "您手动编辑的改动会随下一条消息发送给 AI，帮助 AI 理解您做了哪些修改，从而给出更精准的回复。"

const DIFF_VIEWER_STYLE = `
.diff-attachment-viewer {
  --diff-background-color: transparent;
  --diff-text-color: hsl(var(--foreground) / 0.82);
  --diff-selection-background-color: rgba(148, 163, 184, 0.2);
  --diff-selection-text-color: hsl(var(--foreground) / 0.92);
  --diff-gutter-insert-background-color: rgba(16, 185, 129, 0.15);
  --diff-gutter-insert-text-color: hsl(var(--foreground) / 0.82);
  --diff-gutter-delete-background-color: rgba(244, 63, 94, 0.15);
  --diff-gutter-delete-text-color: hsl(var(--foreground) / 0.82);
  --diff-gutter-selected-background-color: transparent;
  --diff-gutter-selected-text-color: hsl(var(--muted-foreground) / 0.58);
  --diff-code-insert-background-color: rgba(16, 185, 129, 0.15);
  --diff-code-insert-text-color: hsl(var(--foreground) / 0.82);
  --diff-code-delete-background-color: rgba(244, 63, 94, 0.15);
  --diff-code-delete-text-color: hsl(var(--foreground) / 0.82);
  --diff-code-insert-edit-background-color: rgba(16, 185, 129, 0.15);
  --diff-code-insert-edit-text-color: hsl(var(--foreground) / 0.82);
  --diff-code-delete-edit-background-color: rgba(244, 63, 94, 0.15);
  --diff-code-delete-edit-text-color: hsl(var(--foreground) / 0.82);
  --diff-code-selected-background-color: transparent;
  --diff-code-selected-text-color: hsl(var(--foreground) / 0.82);
}

.diff-attachment-viewer .diff,
.diff-attachment-viewer .diff :where(table, tbody, tr, td) {
  background-color: transparent !important;
  border: none;
}

.diff-attachment-viewer .diff,
.diff-attachment-viewer .diff :where(.diff-line, .diff-code, .diff-code-edit) {
  color: hsl(var(--foreground) / 0.82);
}

.diff-attachment-viewer .diff :where(.diff-gutter, .diff-gutter > a) {
  color: hsl(var(--muted-foreground) / 0.58) !important;
}

.diff-attachment-viewer .diff .diff-code,
.diff-attachment-viewer .diff .diff-gutter,
.diff-attachment-viewer .diff .diff-code-selected,
.diff-attachment-viewer .diff .diff-gutter-selected {
  background-color: transparent !important;
}

.diff-attachment-viewer .diff .diff-code-insert,
.diff-attachment-viewer .diff .diff-gutter-insert,
.diff-attachment-viewer .diff .diff-code-insert .diff-code-edit {
  background-color: rgba(16, 185, 129, 0.15) !important;
}

.diff-attachment-viewer .diff .diff-code-delete,
.diff-attachment-viewer .diff .diff-gutter-delete,
.diff-attachment-viewer .diff .diff-code-delete .diff-code-edit {
  background-color: rgba(244, 63, 94, 0.15) !important;
}
`

/** createPatch 输出的是 unified diff，react-diff-view 需要 git diff 格式 */
function toGitDiffFormat(unifiedDiff: string): string {
  const lines = unifiedDiff.split("\n")
  const result: string[] = []
  let fileName = "file"

  for (const line of lines) {
    if (line.startsWith("Index: ")) {
      fileName = line.slice(7)
      result.push(`diff --git a/${fileName} b/${fileName}`)
      continue
    }
    if (line.startsWith("===")) continue
    result.push(line)
  }

  return result.join("\n")
}

function DiffViewer({ diff }: { diff: string }) {
  const files = useMemo(() => {
    try {
      return parseDiff(toGitDiffFormat(diff), { nearbySequences: "zip" })
    } catch {
      return null
    }
  }, [diff])

  const file = files?.[0]

  if (!file) {
    return (
      <pre className="max-h-48 overflow-auto rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--muted))] px-3 py-2 text-[11px] leading-5 text-[hsl(var(--muted-foreground))]">
        {diff}
      </pre>
    )
  }

  return (
    <div className="diff-attachment-viewer max-h-64 overflow-auto rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] text-xs">
      <style>{DIFF_VIEWER_STYLE}</style>
      <Diff viewType="unified" diffType={file.type} hunks={file.hunks}>
        {(hunks) => hunks.map((hunk) => <Hunk key={hunk.content} hunk={hunk} />)}
      </Diff>
    </div>
  )
}

export function DiffAttachment({
  diffs,
  onRemove,
  isSending = false,
}: DiffAttachmentProps) {
  const [expandedPath, setExpandedPath] = useState<string | null>(null)

  if (diffs.length === 0) return null

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex flex-wrap items-center gap-1.5">
        {diffs.map((fileDiff) => (
          <Chip
            key={fileDiff.filePath}
            color="amber"
            label={getFileName(fileDiff.filePath)}
            detail={fileDiff.summary}
            tooltip={`${INFO_TEXT}\n\n点击查看具体改动内容`}
            onClick={() =>
              setExpandedPath((prev) =>
                prev === fileDiff.filePath ? null : fileDiff.filePath,
              )
            }
            onRemove={() => onRemove(fileDiff.filePath)}
            disabled={isSending}
          />
        ))}
        {isSending && (
          <span className="text-[11px] text-[hsl(var(--muted-foreground))]">发送中...</span>
        )}
      </div>

      {expandedPath && (() => {
        const diff = diffs.find((d) => d.filePath === expandedPath)?.diff
        return diff ? <DiffViewer diff={diff} /> : null
      })()}
    </div>
  )
}
