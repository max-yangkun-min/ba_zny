import { apiFetchText, getBaseUrl, useAuthStore, useUiStore } from "@agent/core"
import { FileCode2, FileImage, FileJson, FileText } from "lucide-react"
import { useEffect, useState } from "react"
import { Streamdown } from "streamdown"

const IMG_EXTS = new Set(["png", "jpg", "jpeg", "gif", "svg", "webp", "ico", "bmp"])
const MD_EXTS = new Set(["md", "markdown"])
const JSON_EXTS = new Set(["json", "jsonl"])
const PDF_EXTS = new Set(["pdf"])
const HTML_EXTS = new Set(["html", "htm"])

function getExt(fileName: string): string {
  return fileName.split(".").pop()?.toLowerCase() ?? ""
}

/** Sort: figure.png first → explanation.md → mechanism.md → data.json → others */
export function sortFiles(files: { path: string; fileName: string }[]) {
  return [...files].sort((a, b) => {
    const ea = getExt(a.fileName)
    const eb = getExt(b.fileName)
    const order = (ext: string) =>
      IMG_EXTS.has(ext) ? 0 : MD_EXTS.has(ext) ? 1 : JSON_EXTS.has(ext) ? 2 : 3
    return order(ea) - order(eb)
  })
}

export function getFileIcon(fileName: string) {
  const ext = getExt(fileName)
  if (IMG_EXTS.has(ext)) return <FileImage size={14} />
  if (JSON_EXTS.has(ext)) return <FileJson size={14} />
  if (["ts", "tsx", "js", "jsx", "py", "go", "rs", "java", "c", "cpp", "h"].includes(ext))
    return <FileCode2 size={14} />
  return <FileText size={14} />
}

function ImageCard({ file, sessionId }: { file: { path: string; fileName: string }; sessionId: string }) {
  const [blobUrl, setBlobUrl] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    let url: string | null = null
    const apiPath = `/api/sessions/${sessionId}/files/${encodeURIComponent(file.path)}`
    fetch(`${getBaseUrl()}${apiPath}`, {
      headers: { Authorization: `Bearer ${useAuthStore.getState().token ?? ""}` },
    })
      .then((res) => (res.ok ? res.blob() : null))
      .then((blob) => {
        if (blob && !cancelled) {
          url = URL.createObjectURL(blob)
          setBlobUrl(url)
        }
      })
      .catch(() => {})
    return () => {
      cancelled = true
      if (url) URL.revokeObjectURL(url)
    }
  }, [sessionId, file.path])

  return (
    <div className="overflow-hidden rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))]">
      <div className="flex items-center gap-2 border-b border-[hsl(var(--border))] px-3 py-2">
        <FileImage size={14} className="text-[hsl(var(--primary))]" />
        <span className="truncate font-mono text-xs text-[hsl(var(--foreground))]">{file.fileName}</span>
      </div>
      <div className="p-2">
        {blobUrl ? (
          <img src={blobUrl} alt={file.fileName} className="w-full rounded-lg object-contain" />
        ) : (
          <span className="text-xs text-[hsl(var(--muted-foreground))]">加载中...</span>
        )}
      </div>
    </div>
  )
}

function MarkdownCard({
  file,
  sessionId,
}: { file: { path: string; fileName: string }; sessionId: string }) {
  const [content, setContent] = useState<string | null>(null)
  const [error, setError] = useState(false)

  useEffect(() => {
    setContent(null)
    setError(false)
    let cancelled = false
    apiFetchText(`/api/sessions/${sessionId}/files/${encodeURIComponent(file.path)}`)
      .then((text) => {
        if (!cancelled) setContent(text)
      })
      .catch(() => {
        if (!cancelled) setError(true)
      })
    return () => {
      cancelled = true
    }
  }, [sessionId, file.path])

  return (
    <div className="overflow-hidden rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))]">
      <div className="flex items-center gap-2 border-b border-[hsl(var(--border))] px-3 py-2">
        <FileText size={14} className="text-[hsl(var(--primary))]" />
        <span className="truncate font-mono text-xs text-[hsl(var(--foreground))]">{file.fileName}</span>
      </div>
      <div className="px-4 py-3">
        {error ? (
          <span className="text-xs text-[hsl(var(--muted-foreground))]">无法加载文件内容</span>
        ) : content == null ? (
          <span className="text-xs text-[hsl(var(--muted-foreground))]">加载中...</span>
        ) : (
          <Streamdown className="prose prose-sm prose-invert max-w-none">{content}</Streamdown>
        )}
      </div>
    </div>
  )
}

function JsonCard({
  file,
  sessionId,
}: { file: { path: string; fileName: string }; sessionId: string }) {
  const [content, setContent] = useState<string | null>(null)
  const [error, setError] = useState(false)

  useEffect(() => {
    setContent(null)
    setError(false)
    let cancelled = false
    apiFetchText(`/api/sessions/${sessionId}/files/${encodeURIComponent(file.path)}`)
      .then((text) => {
        if (!cancelled) {
          try {
            setContent(JSON.stringify(JSON.parse(text), null, 2))
          } catch {
            setContent(text)
          }
        }
      })
      .catch(() => {
        if (!cancelled) setError(true)
      })
    return () => {
      cancelled = true
    }
  }, [sessionId, file.path])

  return (
    <div className="overflow-hidden rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))]">
      <div className="flex items-center gap-2 border-b border-[hsl(var(--border))] px-3 py-2">
        <FileJson size={14} className="text-[hsl(var(--primary))]" />
        <span className="truncate font-mono text-xs text-[hsl(var(--foreground))]">{file.fileName}</span>
      </div>
      <div className="px-4 py-3">
        {error ? (
          <span className="text-xs text-[hsl(var(--muted-foreground))]">无法加载文件内容</span>
        ) : content == null ? (
          <span className="text-xs text-[hsl(var(--muted-foreground))]">加载中...</span>
        ) : (
          <pre className="overflow-auto rounded-lg bg-[hsl(var(--muted))] p-3 text-xs text-[hsl(var(--foreground))]">
            {content}
          </pre>
        )}
      </div>
    </div>
  )
}

function GenericFileCard({ file, sessionId }: { file: { path: string; fileName: string }; sessionId: string }) {
  const pushArtifact = useUiStore((s) => s.pushArtifact)

  const handleClick = async () => {
    const ext = getExt(file.fileName)
    const fileUrl = `${getBaseUrl()}/api/sessions/${sessionId}/files/${encodeURIComponent(file.path)}`

    if (PDF_EXTS.has(ext)) {
      pushArtifact({ type: "pdf", content: fileUrl, title: file.fileName, key: file.path })
      return
    }

    try {
      const content = await apiFetchText(
        `/api/sessions/${sessionId}/files/${encodeURIComponent(file.path)}`,
      )
      let type: "file" | "markdown" | "html" = "file"
      if (HTML_EXTS.has(ext)) type = "html"
      pushArtifact({ type, content, title: file.fileName, key: file.path })
    } catch {
      /* file may not exist */
    }
  }

  return (
    <button
      type="button"
      onClick={() => void handleClick()}
      className="flex w-full items-center gap-2.5 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2.5 text-left transition-colors hover:bg-[hsl(var(--accent))]"
    >
      <span className="text-[hsl(var(--primary))]">{getFileIcon(file.fileName)}</span>
      <span className="min-w-0 flex-1 truncate font-mono text-xs text-[hsl(var(--foreground))]">
        {file.fileName}
      </span>
      <span className="shrink-0 text-[10px] text-[hsl(var(--muted-foreground))]">
        {file.path.split("/").slice(0, -1).join("/")}
      </span>
    </button>
  )
}

interface FileCardProps {
  file: { path: string; fileName: string }
  sessionId: string
}

export function FileCard({ file, sessionId }: FileCardProps) {
  const ext = getExt(file.fileName)
  if (IMG_EXTS.has(ext)) return <ImageCard file={file} sessionId={sessionId} />
  if (MD_EXTS.has(ext)) return <MarkdownCard file={file} sessionId={sessionId} />
  if (JSON_EXTS.has(ext)) return <JsonCard file={file} sessionId={sessionId} />
  return <GenericFileCard file={file} sessionId={sessionId} />
}
