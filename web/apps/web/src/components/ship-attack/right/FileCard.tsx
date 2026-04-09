import { MarkdownContent, apiFetchText, getAuthedUrl, getBaseUrl, useAuthStore, useUiStore } from "@agent/core"
import { useQueries, useQuery } from "@tanstack/react-query"
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  FileCode2,
  FileImage,
  FileJson,
  FileText,
} from "lucide-react"
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react"
import { ImageLightbox } from "./ImageLightbox"

const FILE_DISPLAY_NAME: Record<string, string> = {
  "explanation.md": "战术分析",
  "summary.md": "阶段总结",
  "mechanism.md": "战法机理",
  "data.json": "核心数据",
}

export function getDisplayName(fileName: string): string {
  if (FILE_DISPLAY_NAME[fileName]) return FILE_DISPLAY_NAME[fileName]
  if (/^figure.*\.png$/i.test(fileName)) return "分析图"
  return fileName
}

/** 带后缀的显示名，用于关键输出列表 */
export function getDisplayNameWithExt(fileName: string): string {
  const dotIdx = fileName.lastIndexOf(".")
  const ext = dotIdx >= 0 ? fileName.slice(dotIdx) : ""
  const base = FILE_DISPLAY_NAME[fileName]
  if (base) return `${base}${ext}`
  if (/^figure.*\.png$/i.test(fileName)) return `分析图${ext}`
  return fileName
}

export function isFigureImage(fileName: string): boolean {
  return /^figure.*\.png$/i.test(fileName)
}

const COLLAPSED_HEIGHT = 200

function useCollapsible() {
  const contentRef = useRef<HTMLDivElement>(null)
  const [expanded, setExpanded] = useState(false)
  const [needsCollapse, setNeedsCollapse] = useState(false)

  const measure = useCallback(() => {
    if (contentRef.current) {
      setNeedsCollapse(contentRef.current.scrollHeight > COLLAPSED_HEIGHT)
    }
  }, [])

  useEffect(() => {
    measure()
    const observer = new ResizeObserver(measure)
    if (contentRef.current) observer.observe(contentRef.current)
    return () => observer.disconnect()
  }, [measure])

  return { contentRef, expanded, setExpanded, needsCollapse }
}

function CardWrapper({
  fileName,
  icon,
  children,
}: {
  fileName: string
  icon: ReactNode
  children: ReactNode
}) {
  const [collapsed, setCollapsed] = useState(false)

  return (
    <div className="overflow-hidden rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))]">
      <button
        type="button"
        onClick={() => setCollapsed(!collapsed)}
        className="flex w-full items-center gap-2 border-b border-[hsl(var(--border))] px-3 py-2 text-left transition-colors hover:bg-[hsl(var(--accent)/0.5)]"
      >
        {collapsed ? (
          <ChevronRight size={14} className="shrink-0 text-[hsl(var(--muted-foreground))]" />
        ) : (
          <ChevronDown size={14} className="shrink-0 text-[hsl(var(--muted-foreground))]" />
        )}
        <span className="shrink-0 text-[hsl(var(--primary))]">{icon}</span>
        <span className="truncate font-mono text-xs text-[hsl(var(--foreground))]">{fileName}</span>
      </button>
      <div className={collapsed ? "hidden" : undefined}>{children}</div>
    </div>
  )
}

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

function ImageCard({
  file,
  sessionId,
}: { file: { path: string; fileName: string }; sessionId: string }) {
  const [lightboxOpen, setLightboxOpen] = useState(false)
  const apiPath = `/api/sessions/${sessionId}/files/${encodeURIComponent(file.path)}`
  const { data: blobUrl } = useQuery({
    queryKey: ["session-image", sessionId, file.path],
    queryFn: async ({ signal }) => {
      const res = await fetch(`${getBaseUrl()}${apiPath}`, {
        signal,
        headers: { Authorization: `Bearer ${useAuthStore.getState().token ?? ""}` },
      })
      if (!res.ok) throw new Error("Failed to fetch image")
      const blob = await res.blob()
      return URL.createObjectURL(blob)
    },
  })

  // Revoke ObjectURL on unmount or when blobUrl changes
  const prevUrlRef = useRef(blobUrl)
  useEffect(() => {
    if (prevUrlRef.current && prevUrlRef.current !== blobUrl) {
      URL.revokeObjectURL(prevUrlRef.current)
    }
    prevUrlRef.current = blobUrl
    return () => {
      if (blobUrl) URL.revokeObjectURL(blobUrl)
    }
  }, [blobUrl])

  return (
    <CardWrapper fileName={getDisplayName(file.fileName)} icon={<FileImage size={14} />}>
      <div className="p-2">
        {blobUrl ? (
          <>
            <button
              type="button"
              onClick={() => setLightboxOpen(true)}
              className="w-full cursor-pointer rounded-lg transition-opacity hover:opacity-90"
            >
              <img
                src={blobUrl}
                alt={file.fileName}
                className="w-full rounded-lg object-contain"
              />
            </button>
            <ImageLightbox
              open={lightboxOpen}
              onOpenChange={setLightboxOpen}
              images={blobUrl ? [{ src: blobUrl, alt: file.fileName }] : []}
            />
          </>
        ) : (
          <span className="text-xs text-[hsl(var(--muted-foreground))]">加载中...</span>
        )}
      </div>
    </CardWrapper>
  )
}

function MarkdownCard({
  file,
  sessionId,
}: { file: { path: string; fileName: string }; sessionId: string }) {
  const [content, setContent] = useState<string | null>(null)
  const [error, setError] = useState(false)
  const { contentRef, expanded, setExpanded, needsCollapse } = useCollapsible()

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
    <CardWrapper fileName={getDisplayName(file.fileName)} icon={<FileText size={14} />}>
      <div className="relative">
        <div
          ref={contentRef}
          className="px-4 py-3 overflow-hidden transition-[max-height] duration-300"
          style={!expanded ? { maxHeight: COLLAPSED_HEIGHT } : undefined}
        >
          {error ? (
            <span className="text-xs text-[hsl(var(--muted-foreground))]">无法加载文件内容</span>
          ) : content == null ? (
            <span className="text-xs text-[hsl(var(--muted-foreground))]">加载中...</span>
          ) : (
            <MarkdownContent className="prose prose-sm prose-invert max-w-none">
              {content}
            </MarkdownContent>
          )}
        </div>
        {needsCollapse && !expanded && (
          <div className="pointer-events-none absolute bottom-0 left-0 right-0 h-16 bg-gradient-to-t from-[hsl(var(--card))] to-transparent" />
        )}
      </div>
      {needsCollapse && (
        <button
          type="button"
          onClick={() => setExpanded(!expanded)}
          className="flex w-full items-center justify-center gap-1 border-t border-[hsl(var(--border))] py-1.5 text-[11px] text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
        >
          {expanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
          {expanded ? "收起" : "展开全部"}
        </button>
      )}
    </CardWrapper>
  )
}

function JsonCard({
  file,
  sessionId,
}: { file: { path: string; fileName: string }; sessionId: string }) {
  const [content, setContent] = useState<string | null>(null)
  const [error, setError] = useState(false)
  const { contentRef, expanded, setExpanded, needsCollapse } = useCollapsible()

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
    <CardWrapper fileName={getDisplayName(file.fileName)} icon={<FileJson size={14} />}>
      <div className="relative">
        <div
          ref={contentRef}
          className="px-4 py-3 overflow-hidden transition-[max-height] duration-300"
          style={!expanded ? { maxHeight: COLLAPSED_HEIGHT } : undefined}
        >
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
        {needsCollapse && !expanded && (
          <div className="pointer-events-none absolute bottom-0 left-0 right-0 h-16 bg-gradient-to-t from-[hsl(var(--card))] to-transparent" />
        )}
      </div>
      {needsCollapse && (
        <button
          type="button"
          onClick={() => setExpanded(!expanded)}
          className="flex w-full items-center justify-center gap-1 border-t border-[hsl(var(--border))] py-1.5 text-[11px] text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
        >
          {expanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
          {expanded ? "收起" : "展开全部"}
        </button>
      )}
    </CardWrapper>
  )
}

function GenericFileCard({
  file,
  sessionId,
}: { file: { path: string; fileName: string }; sessionId: string }) {
  const pushArtifact = useUiStore((s) => s.pushArtifact)

  const handleClick = async () => {
    const ext = getExt(file.fileName)
    const fileUrl = getAuthedUrl(`/api/sessions/${sessionId}/files/${encodeURIComponent(file.path)}`)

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

export function ImageGalleryCard({
  files,
  sessionId,
}: { files: { path: string; fileName: string }[]; sessionId: string }) {
  const [currentIndex, setCurrentIndex] = useState(0)
  const [lightboxOpen, setLightboxOpen] = useState(false)
  const [frozenLightbox, setFrozenLightbox] = useState<{
    images: { src: string; alt: string }[]
    initialIndex: number
  }>({ images: [], initialIndex: 0 })

  // Reset index when files change to avoid out-of-bounds access
  useEffect(() => {
    setCurrentIndex(0)
  }, [files.length])

  const imageQueries = useQueries({
    queries: files.map((file) => ({
      queryKey: ["session-image", sessionId, file.path] as const,
      queryFn: async ({ signal }: { signal: AbortSignal }) => {
        const apiPath = `/api/sessions/${sessionId}/files/${encodeURIComponent(file.path)}`
        const res = await fetch(`${getBaseUrl()}${apiPath}`, {
          signal,
          headers: { Authorization: `Bearer ${useAuthStore.getState().token ?? ""}` },
        })
        if (!res.ok) throw new Error("Failed to fetch image")
        const blob = await res.blob()
        return URL.createObjectURL(blob)
      },
    })),
  })

  // Revoke superseded blob URLs immediately, and all on unmount
  const urlMapRef = useRef(new Map<string, string>())
  for (let i = 0; i < imageQueries.length; i++) {
    const url = imageQueries[i].data
    const key = files[i]?.path ?? String(i)
    const prev = urlMapRef.current.get(key)
    if (prev && url && prev !== url) URL.revokeObjectURL(prev)
    if (url) urlMapRef.current.set(key, url)
  }
  useEffect(() => {
    const urls = urlMapRef.current
    return () => {
      for (const url of urls.values()) URL.revokeObjectURL(url)
    }
  }, [])

  const safeIndex = Math.min(currentIndex, Math.max(0, files.length - 1))
  const currentBlobUrl = imageQueries[safeIndex]?.data

  // Keep placeholders so indices stay aligned with files order
  const lightboxImages = imageQueries.map((q, i) => ({
    src: q.data ?? "",
    alt: files[i].fileName,
    loaded: !!q.data,
  }))

  const displayLabel = files.length > 1 ? `分析图 (${files.length}张)` : "分析图"

  return (
    <CardWrapper fileName={displayLabel} icon={<FileImage size={14} />}>
      <div className="p-2">
        {/* Image display area */}
        {currentBlobUrl ? (
          <button
            type="button"
            onClick={() => {
              const loaded = lightboxImages.filter((img) => img.loaded)
              const mappedIndex = Math.max(
                0,
                lightboxImages.slice(0, safeIndex + 1).filter((img) => img.loaded).length - 1,
              )
              setFrozenLightbox({ images: loaded, initialIndex: mappedIndex })
              setLightboxOpen(true)
            }}
            className="w-full cursor-pointer rounded-lg transition-opacity hover:opacity-90"
          >
            <img
              src={currentBlobUrl}
              alt={files[safeIndex].fileName}
              className="w-full rounded-lg object-contain"
            />
          </button>
        ) : (
          <span className="text-xs text-[hsl(var(--muted-foreground))]">加载中...</span>
        )}

        {/* Navigation controls - always visible when multiple images */}
        {files.length > 1 && (
          <div className="mt-2 flex items-center justify-center gap-3">
            <button
              type="button"
              onClick={() => setCurrentIndex((i) => Math.max(0, i - 1))}
              disabled={safeIndex === 0}
              className="rounded-full p-1 text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))] disabled:opacity-30"
            >
              <ChevronLeft size={16} />
            </button>
            <span className="text-xs text-[hsl(var(--muted-foreground))]">
              {safeIndex + 1} / {files.length}
            </span>
            <button
              type="button"
              onClick={() => setCurrentIndex((i) => Math.min(files.length - 1, i + 1))}
              disabled={safeIndex === files.length - 1}
              className="rounded-full p-1 text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))] disabled:opacity-30"
            >
              <ChevronRight size={16} />
            </button>
          </div>
        )}

        <ImageLightbox
          open={lightboxOpen}
          onOpenChange={setLightboxOpen}
          images={frozenLightbox.images}
          initialIndex={frozenLightbox.initialIndex}
        />
      </div>
    </CardWrapper>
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
