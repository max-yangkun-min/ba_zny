import { useEffect, useState } from "react"
import { codeToHtml } from "shiki"

const EXT_TO_LANG: Record<string, string> = {
  ".js": "javascript",
  ".jsx": "jsx",
  ".ts": "typescript",
  ".tsx": "tsx",
  ".py": "python",
  ".rs": "rust",
  ".go": "go",
  ".java": "java",
  ".rb": "ruby",
  ".sh": "bash",
  ".bash": "bash",
  ".zsh": "bash",
  ".css": "css",
  ".scss": "scss",
  ".html": "html",
  ".htm": "html",
  ".json": "json",
  ".yaml": "yaml",
  ".yml": "yaml",
  ".toml": "toml",
  ".xml": "xml",
  ".sql": "sql",
  ".md": "markdown",
  ".c": "c",
  ".cpp": "cpp",
  ".h": "c",
  ".hpp": "cpp",
  ".swift": "swift",
  ".kt": "kotlin",
  ".vue": "vue",
  ".svelte": "svelte",
  ".dockerfile": "dockerfile",
}

function getLang(title?: string): string {
  if (!title) return "text"
  const dot = title.lastIndexOf(".")
  if (dot < 0) return "text"
  const ext = title.slice(dot).toLowerCase()
  // Dockerfile special case
  if (title.toLowerCase() === "dockerfile") return "dockerfile"
  return EXT_TO_LANG[ext] ?? "text"
}

export function FilePreview({ content, title }: { content: string; title?: string }) {
  const [html, setHtml] = useState<string | null>(null)
  const lang = getLang(title)

  useEffect(() => {
    let cancelled = false
    if (lang === "text") {
      setHtml(null)
      return
    }
    codeToHtml(content, {
      lang,
      theme: "github-dark-default",
    }).then((result) => {
      if (!cancelled) setHtml(result)
    })
    return () => {
      cancelled = true
    }
  }, [content, lang])

  return (
    <div className="p-3">
      {title && (
        <div className="mb-2 text-xs font-mono text-[hsl(var(--muted-foreground))]">{title}</div>
      )}
      {html ? (
        <div
          className="overflow-x-auto rounded text-xs [&_pre]:p-3 [&_pre]:!bg-[hsl(var(--muted))] [&_code]:font-mono"
          // biome-ignore lint/security/noDangerouslySetInnerHtml: shiki output is trusted (generated locally)
          dangerouslySetInnerHTML={{ __html: html }}
        />
      ) : (
        <pre className="overflow-x-auto whitespace-pre-wrap rounded bg-[hsl(var(--muted))] p-3 font-mono text-xs">
          {content}
        </pre>
      )}
    </div>
  )
}
