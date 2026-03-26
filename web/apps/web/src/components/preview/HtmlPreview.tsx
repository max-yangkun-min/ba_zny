import { Code, Eye, ExternalLink } from "lucide-react"
import { useState } from "react"

interface Props {
  content: string
}

export function HtmlPreview({ content }: Props) {
  const [showSource, setShowSource] = useState(false)

  const openInNewWindow = () => {
    const blob = new Blob([content], { type: "text/html" })
    const url = URL.createObjectURL(blob)
    window.open(url, "_blank", "noopener,noreferrer")
    // Revoke after a short delay to allow the new tab to load
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-1 border-b px-2 py-1">
        <button
          type="button"
          onClick={() => setShowSource(false)}
          className={`flex items-center gap-1 rounded px-2 py-1 text-[11px] transition-colors ${
            !showSource
              ? "bg-[hsl(var(--accent))] text-[hsl(var(--foreground))]"
              : "text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
          }`}
        >
          <Eye size={12} />
          渲染
        </button>
        <button
          type="button"
          onClick={() => setShowSource(true)}
          className={`flex items-center gap-1 rounded px-2 py-1 text-[11px] transition-colors ${
            showSource
              ? "bg-[hsl(var(--accent))] text-[hsl(var(--foreground))]"
              : "text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
          }`}
        >
          <Code size={12} />
          源码
        </button>
        <div className="flex-1" />
        <button
          type="button"
          onClick={openInNewWindow}
          className="flex items-center gap-1 rounded px-2 py-1 text-[11px] text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
        >
          <ExternalLink size={12} />
          新窗口
        </button>
      </div>
      <div className="min-h-0 flex-1">
        {showSource ? (
          <pre className="h-full overflow-auto p-4 text-xs text-[hsl(var(--foreground))]">
            <code>{content}</code>
          </pre>
        ) : (
          <iframe
            srcDoc={content}
            title="HTML 预览"
            className="h-full w-full border-0"
            sandbox="allow-scripts allow-forms"
          />
        )}
      </div>
    </div>
  )
}
