import { Download, Loader2 } from "lucide-react"
import { useEffect, useState } from "react"
import { applyEastAsianThemeFonts } from "./docx-theme-fonts"

interface Props {
  fetchFile: (url: string, init?: RequestInit) => Promise<Response>
  src: string
  /** Trusted host CSS with root-relative URLs under this same-origin directory. */
  fonts?: { directory: string; css: string }
}

export function DocxPreview({ src, fetchFile, fonts }: Props) {
  const [container, setContainer] = useState<HTMLElement | null>(null)
  const [isLoading, setIsLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  // A directory source in CSP must end in a slash. Accept only literal path
  // segments, so the host option cannot become an origin-wide or extra source.
  const fontDirectory = fonts && /^(\/[a-zA-Z0-9_-]+)+\/$/.test(fonts.directory)
    && typeof window !== "undefined" && /^https?:$/.test(window.location.protocol)
    ? window.location.origin + fonts.directory
    : ""
  const fontCss = fontDirectory ? fonts?.css : undefined

  useEffect(() => {
    if (!container || !fontCss) return
    const doc = container.ownerDocument
    const style = doc.createElement("style")
    style.textContent = fontCss
    doc.head.appendChild(style)
    return () => style.remove()
  }, [container, fontCss])

  useEffect(() => {
    if (!container) return

    let cancelled = false

    async function load() {
      setIsLoading(true)
      setError(null)

      try {
        const { parseAsync, renderDocument } = await import("docx-preview")
        const response = await fetchFile(src)
        const blob = await response.blob()

        if (cancelled || !container) return
        container.innerHTML = ""

        const options = {
          keepOrigin: Boolean(fontDirectory),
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
        }
        const document = await parseAsync(blob, options)
        if (cancelled) return
        if (fontDirectory) applyEastAsianThemeFonts(document)
        await renderDocument(document, container, undefined, options)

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
  }, [src, fetchFile, container, fontDirectory])

  if (error) {
    return (
      <div className="flex flex-col items-center justify-center gap-3 p-12 text-sm">
        <p className="text-red-400">加载 DOCX 文件失败: {error}</p>
        <a
          href={src}
          download
          className="inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-xs hover:bg-accent"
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
          <Loader2 size={24} className="animate-spin text-muted-foreground" />
        </div>
      )}
      <iframe
        title="Word 预览"
        sandbox="allow-same-origin"
        srcDoc={`<!doctype html><meta charset='utf-8'><meta http-equiv='Content-Security-Policy' content="default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; font-src data: blob:${fontDirectory ? ` ${fontDirectory}` : ""}; base-uri 'none'; form-action 'none'"><style>body{margin:0;padding:16px;background:white}</style>`}
        onLoad={event => setContainer(event.currentTarget.contentDocument?.body ?? null)}
        className="h-full w-full border-0 bg-white"
      />
    </div>
  )
}
