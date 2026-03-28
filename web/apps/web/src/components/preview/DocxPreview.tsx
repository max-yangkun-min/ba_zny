import { Download, Loader2 } from "lucide-react"
import { useEffect, useRef, useState } from "react"

interface Props {
  src: string
}

export function DocxPreview({ src }: Props) {
  const containerRef = useRef<HTMLDivElement>(null)
  const [isLoading, setIsLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const container = containerRef.current
    if (!container) return

    let cancelled = false

    async function load() {
      setIsLoading(true)
      setError(null)

      try {
        const { renderAsync } = await import("docx-preview")
        const response = await fetch(src, { credentials: "include" })
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const blob = await response.blob()

        if (cancelled || !containerRef.current) return
        containerRef.current.innerHTML = ""

        await renderAsync(blob, containerRef.current, undefined, {
          className: "docx-wrapper",
          inWrapper: false,
          ignoreWidth: false,
          ignoreHeight: false,
          ignoreFonts: false,
          breakPages: true,
          ignoreLastRenderedPageBreak: true,
          experimental: false,
          trimXmlDeclaration: true,
          useBase64URL: false,
          renderChanges: false,
          renderHeaders: true,
          renderFooters: true,
          renderFootnotes: true,
          renderEndnotes: true,
        })

        if (!cancelled) setIsLoading(false)
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "加载失败")
          setIsLoading(false)
        }
      }
    }

    load()
    return () => {
      cancelled = true
      if (container) container.innerHTML = ""
    }
  }, [src])

  if (error) {
    return (
      <div className="flex flex-col items-center justify-center gap-3 p-12 text-sm">
        <p className="text-red-400">加载 DOCX 文件失败: {error}</p>
        <a
          href={src}
          download
          className="inline-flex items-center gap-1.5 rounded-lg border border-[hsl(var(--border))] px-3 py-1.5 text-xs hover:bg-[hsl(var(--accent))]"
        >
          <Download size={14} />
          下载文件
        </a>
      </div>
    )
  }

  return (
    <div className="h-full overflow-auto">
      {isLoading && (
        <div className="flex items-center justify-center py-12">
          <Loader2 size={24} className="animate-spin text-[hsl(var(--muted-foreground))]" />
        </div>
      )}
      <div
        ref={containerRef}
        className="docx-container bg-white p-4"
        style={{ minHeight: isLoading ? "200px" : "auto" }}
      />
    </div>
  )
}
