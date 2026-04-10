import { MarkdownContent, apiFetchText, getAuthedUrl } from "@agent/core"
import { useQuery } from "@tanstack/react-query"
import { Download, ExternalLink, X } from "lucide-react"
import { useEffect } from "react"
import { createPortal } from "react-dom"
import { getDisplayName } from "../right/FileCard"

const MD_EXTS = new Set(["md", "markdown"])
const JSON_EXTS = new Set(["json", "jsonl"])

function getExt(fileName: string): string {
  return fileName.split(".").pop()?.toLowerCase() ?? ""
}

interface FilePreviewDialogProps {
  file: { path: string; fileName: string }
  sessionId: string
  onClose: () => void
}

export function FilePreviewDialog({ file, sessionId, onClose }: FilePreviewDialogProps) {
  const ext = getExt(file.fileName)
  const fileUrl = getAuthedUrl(
    `/api/sessions/${sessionId}/files/${encodeURIComponent(file.path)}`,
  )

  const handleDownload = async () => {
    const res = await fetch(fileUrl)
    const blob = await res.blob()
    const blobUrl = URL.createObjectURL(blob)
    const a = document.createElement("a")
    a.href = blobUrl
    a.download = file.fileName
    a.click()
    URL.revokeObjectURL(blobUrl)
  }

  const handleOpenInNewTab = () => {
    window.open(fileUrl, "_blank")
  }

  const { data: content, isLoading } = useQuery({
    queryKey: ["session-file", sessionId, file.path],
    queryFn: ({ signal }) =>
      apiFetchText(`/api/sessions/${sessionId}/files/${encodeURIComponent(file.path)}`, { signal }),
  })

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose()
    }
    document.addEventListener("keydown", handler)
    return () => document.removeEventListener("keydown", handler)
  }, [onClose])

  useEffect(() => {
    const prev = document.body.style.overflow
    document.body.style.overflow = "hidden"
    return () => {
      document.body.style.overflow = prev
    }
  }, [])

  const renderContent = () => {
    if (isLoading) {
      return <span className="text-sm text-[hsl(var(--muted-foreground))]">加载中...</span>
    }
    if (content == null) {
      return <span className="text-sm text-[hsl(var(--muted-foreground))]">无法加载文件</span>
    }

    if (MD_EXTS.has(ext)) {
      return (
        <MarkdownContent className="prose prose-sm prose-invert max-w-none">{content}</MarkdownContent>
      )
    }

    if (JSON_EXTS.has(ext)) {
      let formatted = content
      try {
        formatted = JSON.stringify(JSON.parse(content), null, 2)
      } catch {
        /* keep raw */
      }
      return (
        <pre className="overflow-auto rounded-lg bg-[hsl(var(--muted))] p-3 text-xs text-[hsl(var(--foreground))]">
          {formatted}
        </pre>
      )
    }

    return (
      <pre className="overflow-auto rounded-lg bg-[hsl(var(--muted))] p-3 text-xs text-[hsl(var(--foreground))]">
        {content}
      </pre>
    )
  }

  return createPortal(
    // biome-ignore lint/a11y/useKeyWithClickEvents: ESC handler is registered via useEffect
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/80"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div className="absolute right-4 top-4 z-10 flex items-center gap-1.5">
        <button
          type="button"
          onClick={handleDownload}
          title="下载文件"
          className="rounded-full bg-black/50 p-2 text-white/80 transition-colors hover:bg-black/70 hover:text-white"
        >
          <Download size={18} />
        </button>
        <button
          type="button"
          onClick={handleOpenInNewTab}
          title="新标签页打开"
          className="rounded-full bg-black/50 p-2 text-white/80 transition-colors hover:bg-black/70 hover:text-white"
        >
          <ExternalLink size={18} />
        </button>
        <button
          type="button"
          onClick={onClose}
          className="rounded-full bg-black/50 p-2 text-white/80 transition-colors hover:bg-black/70 hover:text-white"
        >
          <X size={20} />
        </button>
      </div>

      <div
        data-theme="light"
        className="max-h-[85vh] min-w-[60vw] max-w-[90vw] overflow-y-auto rounded-xl bg-[hsl(var(--card))] p-6 shadow-2xl"
      >
        <h3 className="mb-4 text-sm font-semibold text-[hsl(var(--foreground))]">
          {getDisplayName(file.fileName)}
        </h3>
        {renderContent()}
      </div>
    </div>,
    document.body,
  )
}
