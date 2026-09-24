import { getClient } from "../../../api/client"
import { MessageImage } from "@blade-hq/agent-react/internal"
import { useState } from "react"
import { ImageLightbox } from "../ImageLightbox"
import { extractToolFilePath, formatToolFileName } from "../display-utils"
import type { ToolRendererProps } from "./registry"
import {
  CodePreview,
  extractErrorMessage,
  getFileName,
  getNumberValue,
  getResultImages,
  getResultText,
  getStringValue,
  isPlainObject,
  parseJsonValue,
} from "./shared"

const NUMBERED_LINE_RE = /^(\s*\d+)\t([\s\S]*)$/

function parseReadResult(result?: string | null) {
  if (!result) {
    return {
      checksum: null,
      content: "",
      endLine: null,
      note: null,
      startLine: null,
    }
  }

  let body = result.trimEnd()
  const checksumMatch = body.match(/\n\n\[checksum:\s*([^\]]+)\]\s*$/)
  const checksum = checksumMatch?.[1]?.trim() ?? null

  if (checksumMatch?.index !== undefined) {
    body = body.slice(0, checksumMatch.index).trimEnd()
  }

  const noteMatch = body.match(/\n\n（文件共[\s\S]*?）\s*$/)
  const note = noteMatch?.[0]?.trim() ?? null

  if (noteMatch?.index !== undefined) {
    body = body.slice(0, noteMatch.index).trimEnd()
  }

  const numberedLines = body
    .split("\n")
    .map((line) => {
      const match = line.match(NUMBERED_LINE_RE)
      if (!match) return null
      return {
        number: Number(match[1].trim()),
        text: match[2],
      }
    })
    .filter((line): line is { number: number; text: string } => Boolean(line))

  return {
    checksum,
    content: numberedLines.length > 0 ? numberedLines.map((line) => line.text).join("\n") : body,
    endLine: numberedLines.length > 0 ? numberedLines[numberedLines.length - 1].number : null,
    note,
    startLine: numberedLines.length > 0 ? numberedLines[0].number : null,
  }
}

function formatLineRange(startLine: number | null, endLine: number | null): string | null {
  if (startLine === null || endLine === null) return null
  return startLine === endLine ? `第 ${startLine} 行` : `第 ${startLine}-${endLine} 行`
}

export function FileReadRenderer({ toolCall }: ToolRendererProps) {
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null)

  const argsValue = parseJsonValue(toolCall.arguments)
  const args = isPlainObject(argsValue) ? argsValue : null
  const filePath = extractToolFilePath(toolCall)
  const fileName = getFileName(filePath)
  const displayName = filePath ? formatToolFileName(filePath) : fileName
  const description = getStringValue(args, "description")

  // 提取文本和图片
  const resultText = getResultText(toolCall.result)
  const images = getResultImages(toolCall.result)
  const imageUrls = images.map((image) => image.url)
  const isImageResult = imageUrls.length > 0

  const errorMessage = extractErrorMessage(resultText)
  const { checksum, content, note, startLine, endLine } = parseReadResult(resultText)
  const fallbackStart = getNumberValue(args, "offset") ?? 1
  const lineCount = content ? content.split("\n").length : 0
  const resolvedStartLine = startLine ?? (lineCount > 0 ? fallbackStart : null)
  const resolvedEndLine =
    endLine ?? (resolvedStartLine !== null && lineCount > 0 ? resolvedStartLine + lineCount - 1 : null)
  const lineRange = formatLineRange(resolvedStartLine, resolvedEndLine)

  return (
    <div className="space-y-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="truncate font-mono text-[11px] text-[hsl(var(--foreground))]">
            {displayName}
          </div>
          {filePath ? (
            <div className="truncate text-[10px] text-[hsl(var(--muted-foreground))]">
              {filePath}
            </div>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center justify-end gap-1.5">
          {lineRange ? (
            <span className="rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--muted))] px-2 py-0.5 text-[10px] text-[hsl(var(--muted-foreground))]">
              {lineRange}
            </span>
          ) : null}
          {checksum ? (
            <span className="rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--muted))] px-2 py-0.5 font-mono text-[10px] text-[hsl(var(--muted-foreground))]">
              {checksum}
            </span>
          ) : null}
        </div>
      </div>

      {description ? (
        <div className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--muted))]/35 px-3 py-2 text-[11px] text-[hsl(var(--muted-foreground))]">
          {description}
        </div>
      ) : null}

      {errorMessage ? (
        <div className="rounded-lg border border-[hsl(var(--swf-danger)/0.3)] bg-[hsl(var(--swf-danger-soft))] px-3 py-2 text-[11px] text-[hsl(var(--swf-danger))]">
          {errorMessage}
        </div>
      ) : null}

      {isImageResult ? (
        <div className="grid gap-2">
          {imageUrls.map((url, idx) => (
            <button
              type="button"
              key={url.slice(0, 64)}
              onClick={() => setLightboxIndex(idx)}
              className="cursor-zoom-in"
              title="查看大图"
            >
              <MessageImage
                client={url.startsWith("/api/") ? getClient() : undefined}
                src={url}
                width={images[idx].width}
                height={images[idx].height}
                alt={fileName}
                className="max-h-64 rounded-lg border border-[hsl(var(--border))] object-contain"
              />
            </button>
          ))}
          <ImageLightbox
            open={lightboxIndex != null}
            onOpenChange={(open) => {
              if (!open) setLightboxIndex(null)
            }}
            images={imageUrls.map((url) => ({ src: url, alt: fileName }))}
            initialIndex={lightboxIndex ?? 0}
          />
          {content ? (
            <div className="text-[11px] text-[hsl(var(--muted-foreground))]">{content}</div>
          ) : null}
        </div>
      ) : !errorMessage ? (
        <CodePreview content={content} filePath={filePath} className="max-h-[360px]" />
      ) : null}

      {note ? (
        <div className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--muted))]/35 px-3 py-2 text-[11px] text-[hsl(var(--muted-foreground))]">
          {note}
        </div>
      ) : null}
    </div>
  )
}
