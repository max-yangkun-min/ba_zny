import { useHighlightedCodeHtml } from "../../../lib/code-highlight"
import { cn } from "../../../lib/utils"

const EXT_TO_LANG: Record<string, string> = {
  ".bash": "bash",
  ".css": "css",
  ".go": "go",
  ".htm": "html",
  ".html": "html",
  ".js": "javascript",
  ".json": "json",
  ".jsx": "jsx",
  ".md": "markdown",
  ".py": "python",
  ".rs": "rust",
  ".scss": "css",
  ".sh": "bash",
  ".ts": "typescript",
  ".tsx": "tsx",
  ".yaml": "yaml",
  ".yml": "yaml",
  ".zsh": "bash",
}

export function parseJsonValue(value?: string | null): unknown {
  if (!value) return null
  try {
    return JSON.parse(value)
  } catch {
    return null
  }
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

export function getStringValue(
  data: Record<string, unknown> | null,
  key: string,
): string | null {
  const value = data?.[key]
  return typeof value === "string" && value.trim() ? value.trim() : null
}

export function getNumberValue(
  data: Record<string, unknown> | null,
  key: string,
): number | null {
  const value = data?.[key]
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

export function getBooleanValue(
  data: Record<string, unknown> | null,
  key: string,
): boolean {
  return data?.[key] === true
}

export function extractErrorMessage(value?: string | null): string | null {
  if (!value?.trim()) return null
  const parsed = parseJsonValue(value)
  if (!isPlainObject(parsed)) return null
  return typeof parsed.error === "string" && parsed.error.trim() ? parsed.error.trim() : null
}

export function getFileName(filePath?: string | null): string {
  if (!filePath) return "未命名文件"
  return filePath.split("/").pop() ?? filePath
}

export function getCodeLanguage(filePath?: string | null): string | null {
  if (!filePath) return null
  const dotIndex = filePath.lastIndexOf(".")
  if (dotIndex < 0) return null
  return EXT_TO_LANG[filePath.slice(dotIndex).toLowerCase()] ?? null
}

export function formatBytes(size?: number | null): string | null {
  if (typeof size !== "number" || !Number.isFinite(size) || size < 0) return null
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
  return `${(size / (1024 * 1024)).toFixed(1)} MB`
}

interface CodePreviewProps {
  content: string
  filePath?: string | null
  emptyLabel?: string
  className?: string
}

export function CodePreview({
  content,
  filePath,
  emptyLabel = "（暂无内容）",
  className,
}: CodePreviewProps) {
  const { highlightedHtml } = useHighlightedCodeHtml(content, getCodeLanguage(filePath))

  if (!content.trim()) {
    return (
      <pre
        className={cn(
          "overflow-auto rounded-lg border border-[hsl(var(--border))]",
          "bg-[hsl(var(--muted))]/35 p-3 font-mono text-[11px] text-[hsl(var(--muted-foreground))]",
          className,
        )}
      >
        <code>{emptyLabel}</code>
      </pre>
    )
  }

  return (
    <pre
      className={cn(
        "overflow-auto rounded-lg border border-[hsl(var(--border))]",
        "bg-[hsl(var(--muted))]/35 p-3 text-[11px]",
        className,
      )}
    >
      {highlightedHtml ? (
        <code
          className="font-mono"
          // biome-ignore lint/security/noDangerouslySetInnerHtml: syntax highlighting output is generated locally
          dangerouslySetInnerHTML={{ __html: highlightedHtml }}
        />
      ) : (
        <code className="whitespace-pre-wrap break-words font-mono text-[hsl(var(--foreground))]">
          {content}
        </code>
      )}
    </pre>
  )
}
