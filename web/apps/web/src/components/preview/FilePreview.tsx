import { useHighlightedCodeHtml } from "@blade-hq/agent-kit/react"
import { useMemo } from "react"

const EXT_TO_LANG: Record<string, string> = {
  ".js": "javascript",
  ".jsx": "jsx",
  ".ts": "typescript",
  ".tsx": "tsx",
  ".py": "python",
  ".rs": "rust",
  ".go": "go",
  ".sh": "bash",
  ".bash": "bash",
  ".zsh": "bash",
  ".json": "json",
  ".yaml": "yaml",
  ".yml": "yaml",
  ".md": "markdown",
  ".css": "css",
  ".scss": "css",
  ".html": "html",
  ".htm": "html",
}

function getLang(title?: string): string | null {
  if (!title) return null
  const dot = title.lastIndexOf(".")
  if (dot < 0) return null
  const ext = title.slice(dot).toLowerCase()
  return EXT_TO_LANG[ext] ?? null
}

function formatIfJson(content: string, lang: string | null): string {
  if (lang !== "json") return content
  try {
    return JSON.stringify(JSON.parse(content), null, 2)
  } catch {
    return content
  }
}

export function FilePreview({ content, title }: { content: string; title?: string }) {
  const lang = getLang(title)
  const displayContent = useMemo(() => formatIfJson(content, lang), [content, lang])
  const { highlightedHtml } = useHighlightedCodeHtml(displayContent, lang)

  return (
    <div className="p-3">
      {title && (
        <div className="mb-2 text-xs font-mono text-[hsl(var(--muted-foreground))]">{title}</div>
      )}
      {highlightedHtml ? (
        <pre className="overflow-x-auto rounded bg-[hsl(var(--muted))] p-3 text-xs">
          <code
            className="shiki font-mono"
            // biome-ignore lint/security/noDangerouslySetInnerHtml: syntax highlighting output is generated locally
            dangerouslySetInnerHTML={{ __html: highlightedHtml }}
          />
        </pre>
      ) : (
        <pre className="overflow-x-auto whitespace-pre-wrap rounded bg-[hsl(var(--muted))] p-3 font-mono text-xs">
          {displayContent}
        </pre>
      )}
    </div>
  )
}
