import { apiFetchText, getBaseUrl } from "@agent/core"
import { FileCode2, FileImage, FileText } from "lucide-react"
import { useEffect, useState } from "react"
import { Streamdown } from "streamdown"
import type { PhaseInfo } from "../store"

const IMG_EXTS = new Set(["png", "jpg", "jpeg", "gif", "svg", "webp", "ico", "bmp"])
const MD_EXTS = new Set(["md", "markdown"])

function getExt(fileName: string): string {
  return fileName.split(".").pop()?.toLowerCase() ?? ""
}

function getFileIcon(fileName: string) {
  const ext = getExt(fileName)
  if (IMG_EXTS.has(ext)) return <FileImage size={14} />
  if (["ts", "tsx", "js", "jsx", "py", "go", "rs", "java", "c", "cpp", "h"].includes(ext))
    return <FileCode2 size={14} />
  return <FileText size={14} />
}

/** Sort files: images first, then markdown, then others */
function sortFiles(files: { path: string; fileName: string }[]) {
  return [...files].sort((a, b) => {
    const ea = getExt(a.fileName)
    const eb = getExt(b.fileName)
    const order = (ext: string) => (IMG_EXTS.has(ext) ? 0 : MD_EXTS.has(ext) ? 1 : 2)
    return order(ea) - order(eb)
  })
}

function ImageCard({ file, sessionId }: { file: { path: string; fileName: string }; sessionId: string }) {
  const src = `${getBaseUrl()}/api/sessions/${sessionId}/files/${encodeURIComponent(file.path)}`
  return (
    <div className="overflow-hidden rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))]">
      <div className="flex items-center gap-2 border-b border-[hsl(var(--border))] px-3 py-2">
        <FileImage size={14} className="text-[hsl(var(--primary))]" />
        <span className="truncate font-mono text-xs text-[hsl(var(--foreground))]">{file.fileName}</span>
      </div>
      <div className="p-2">
        <img
          src={src}
          alt={file.fileName}
          className="w-full rounded-lg object-contain"
          loading="lazy"
        />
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

function GenericFileCard({ file }: { file: { path: string; fileName: string } }) {
  return (
    <div className="flex items-center gap-2.5 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2.5">
      <span className="text-[hsl(var(--primary))]">{getFileIcon(file.fileName)}</span>
      <span className="min-w-0 flex-1 truncate font-mono text-xs text-[hsl(var(--foreground))]">
        {file.fileName}
      </span>
      <span className="shrink-0 text-[10px] text-[hsl(var(--muted-foreground))]">
        {file.path.split("/").slice(0, -1).join("/")}
      </span>
    </div>
  )
}

interface Props {
  phase: PhaseInfo
  sessionId: string | null
}

export function PhaseArtifacts({ phase, sessionId }: Props) {

  if (phase.files.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center py-8 text-[hsl(var(--muted-foreground))]">
        <FileText size={24} className="mb-2 opacity-40" />
        <span className="text-xs">该阶段暂无文件产出</span>
      </div>
    )
  }

  const sorted = sortFiles(phase.files)

  return (
    <div className="flex flex-col gap-3">
      {sorted.map((file) => {
        const ext = getExt(file.fileName)
        if (IMG_EXTS.has(ext) && sessionId) {
          return <ImageCard key={file.path} file={file} sessionId={sessionId} />
        }
        if (MD_EXTS.has(ext) && sessionId) {
          return <MarkdownCard key={file.path} file={file} sessionId={sessionId} />
        }
        return <GenericFileCard key={file.path} file={file} />
      })}
    </div>
  )
}
