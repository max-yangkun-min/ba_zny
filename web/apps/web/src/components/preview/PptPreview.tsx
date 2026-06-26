import { apiFetchResponse, getBaseUrl } from "@blade-hq/agent-kit/react"
import { Download, FileWarning, Loader2 } from "lucide-react"
import { useDeferredValue, useEffect, useRef, useState } from "react"
import { pptxToHtml } from "@jvmr/pptx-to-html"

interface Props {
  fileUrl: string
  sourceUrl?: string
  title?: string
  fileKey?: string
  revision?: number
}

interface PreviewErrorState {
  title: string
  detail?: string
}

interface RenderedSlide {
  html: string
  width: number
  height: number
}

interface SlideMarkupProps {
  html: string
  width: number
  height: number
  scale: number
}

const PPTX_EXTENSIONS = new Set(["pptx"])
const DEFAULT_SLIDE_SIZE = { width: 960, height: 540 }
const ROOT_STYLE_PATTERN = /<[^>]+style=(['"])(.*?)\1/i
const WIDTH_PATTERN = /\bwidth\s*:\s*([\d.]+)px\b/i
const HEIGHT_PATTERN = /\bheight\s*:\s*([\d.]+)px\b/i

function resolveFileName(title?: string, fileKey?: string, sourceUrl?: string): string {
  if (title?.trim()) return title
  if (fileKey?.trim()) return fileKey.split("/").pop() || fileKey
  if (sourceUrl?.trim()) {
    const path = sourceUrl.split("?")[0] ?? sourceUrl
    return decodeURIComponent(path.split("/").pop() || path)
  }
  return "presentation.pptx"
}

function getExt(fileName: string): string {
  return fileName.split(".").pop()?.toLowerCase() ?? ""
}

function extractSlideSize(html: string): { width: number; height: number } | null {
  const styleMatch = html.match(ROOT_STYLE_PATTERN)
  const styleValue = styleMatch?.[2]
  if (!styleValue) return null

  const widthValue = styleValue.match(WIDTH_PATTERN)?.[1]
  const heightValue = styleValue.match(HEIGHT_PATTERN)?.[1]
  const width = widthValue ? Number.parseFloat(widthValue) : Number.NaN
  const height = heightValue ? Number.parseFloat(heightValue) : Number.NaN

  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return null
  }
  return { width, height }
}

function buildErrorState(fileName: string, error: unknown): PreviewErrorState {
  const ext = getExt(fileName)
  if (!PPTX_EXTENSIONS.has(ext)) {
    return {
      title: "当前仅支持 .pptx 在线预览",
      detail: ".ppt 老格式暂时无法在浏览器内直接解析，你可以先下载原文件查看。",
    }
  }

  const message = error instanceof Error ? error.message.trim() : ""
  if (message === "File not found") {
    return {
      title: "文件不存在",
      detail: "这个 PPTX 文件可能已经被移动或删除。",
    }
  }

  return {
    title: "PPTX 预览暂时不可用",
    detail: message || "这份文件可能包含当前渲染引擎暂不支持的内容，你可以先下载原文件查看。",
  }
}

function SlideMarkup({ html, width, height, scale }: SlideMarkupProps) {
  const hostRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    const host = hostRef.current
    if (!host) return

    const template = document.createElement("template")
    template.innerHTML = html
    host.replaceChildren(template.content.cloneNode(true))

    return () => {
      host.replaceChildren()
    }
  }, [html])

  return (
    <div
      ref={hostRef}
      style={{
        width: `${width}px`,
        height: `${height}px`,
        transform: `scale(${scale})`,
        transformOrigin: "top left",
      }}
    />
  )
}

export function PptPreview({ fileUrl, sourceUrl, title, fileKey, revision }: Props) {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const [slides, setSlides] = useState<RenderedSlide[]>([])
  const [errorState, setErrorState] = useState<PreviewErrorState | null>(null)
  const [isLoading, setIsLoading] = useState(false)
  const [viewportWidth, setViewportWidth] = useState(960)
  const deferredViewportWidth = useDeferredValue(viewportWidth)
  const resolvedFileName = resolveFileName(title, fileKey, sourceUrl ?? fileUrl)
  const loadKey = `${fileUrl}\n${resolvedFileName}\n${revision ?? ""}`

  useEffect(() => {
    const node = containerRef.current
    if (!node) return

    const updateSize = () => {
      const nextWidth = Math.max(Math.floor(node.clientWidth) - 32, 320)
      setViewportWidth(nextWidth)
    }

    updateSize()
    const observer = new ResizeObserver(updateSize)
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    void loadKey
    const ac = new AbortController()
    const ext = getExt(resolvedFileName)

    setSlides([])
    setErrorState(null)
    setIsLoading(false)

    if (!PPTX_EXTENSIONS.has(ext)) {
      setErrorState(buildErrorState(resolvedFileName, null))
      return () => ac.abort()
    }

    async function load() {
      try {
        setIsLoading(true)
        const baseUrl = fileUrl.startsWith("http") ? fileUrl : `${getBaseUrl()}${fileUrl}`
        // Cache-bust the preview fetch: the preview URL is a stable file path with no
        // query, so when a file is regenerated at the same path the browser would serve
        // the stale cached body (showing the old page count) while the download URL —
        // which carries an auth token query — fetches fresh. revision bumps on each
        // artifact update (see event-bridge handleArtifact), so appending it forces a
        // re-fetch whenever the file changes.
        const resolvedUrl =
          revision != null ? `${baseUrl}${baseUrl.includes("?") ? "&" : "?"}v=${revision}` : baseUrl
        const res = await apiFetchResponse(resolvedUrl, { signal: ac.signal })

        const buffer = await res.arrayBuffer()
        if (ac.signal.aborted) return

        const slidesHtml = await pptxToHtml(buffer)
        if (ac.signal.aborted) {
          return
        }

        if (slidesHtml.length === 0) {
          throw new Error("No slides were rendered")
        }

        const firstSlideSize = extractSlideSize(slidesHtml[0]) ?? DEFAULT_SLIDE_SIZE
        const nextSlides = slidesHtml.map((html: string) => {
          const parsedSize = extractSlideSize(html)
          return {
            html,
            width: parsedSize?.width ?? firstSlideSize.width,
            height: parsedSize?.height ?? firstSlideSize.height,
          }
        })

        setSlides(nextSlides)
        setIsLoading(false)
      } catch (error) {
        if (!ac.signal.aborted) {
          setIsLoading(false)
          setErrorState(buildErrorState(resolvedFileName, error))
        }
      }
    }

    void load()
    return () => ac.abort()
  }, [fileUrl, loadKey, resolvedFileName, revision])

  const slideCount = slides.length
  const downloadUrl = sourceUrl ?? fileUrl

  return (
    <div ref={containerRef} className="flex h-full min-h-0 flex-col">
      <div className="flex items-center gap-1 border-b px-2 py-1">
        <span className="px-2 text-[11px] text-[hsl(var(--muted-foreground))]">
          {slideCount > 0 ? `共 ${slideCount} 页` : "--"}
        </span>
        <div className="flex-1" />
        <a
          href={downloadUrl}
          download={resolvedFileName}
          className="flex items-center gap-1 rounded px-2 py-1 text-[11px] text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
        >
          <Download size={12} />
          下载原文件
        </a>
      </div>

      {errorState ? (
        <div className="flex h-full flex-col items-center justify-center gap-3 px-4 text-sm text-[hsl(var(--muted-foreground))]">
          <div className="flex items-center gap-2">
            <FileWarning size={16} />
            <span>{errorState.title}</span>
          </div>
          {errorState.detail ? <p className="max-w-md text-center text-xs">{errorState.detail}</p> : null}
        </div>
      ) : isLoading || slideCount === 0 ? (
        <div className="flex h-full items-center justify-center">
          <Loader2 size={20} className="animate-spin text-[hsl(var(--muted-foreground))]" />
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-auto bg-[hsl(var(--muted))/0.4]">
          <div className="flex min-h-full flex-col items-center gap-6 px-4 py-5">
            {slides.map((slide, index) => {
              const scale = Math.min(Math.max(deferredViewportWidth / slide.width, 0.1), 1)
              const scaledWidth = Math.max(Math.round(slide.width * scale), 1)
              const scaledHeight = Math.max(Math.round(slide.height * scale), 1)

              return (
                <section key={`${resolvedFileName}-${index + 1}`} className="flex flex-col items-center gap-2">
                  <span className="text-[11px] text-[hsl(var(--muted-foreground))]">
                    第 {index + 1} 页
                  </span>
                  <div
                    className="overflow-hidden rounded-xl bg-white shadow-[0_18px_45px_rgba(15,23,42,0.12)]"
                    style={{ width: `${scaledWidth}px`, height: `${scaledHeight}px` }}
                  >
                    <SlideMarkup
                      html={slide.html}
                      width={slide.width}
                      height={slide.height}
                      scale={scale}
                    />
                  </div>
                </section>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}
