import { getBaseUrl, useAuthStore } from "@blade-hq/agent-kit"
import { Download, ExternalLink, FileWarning, Loader2 } from "lucide-react"
import { useEffect, useState } from "react"

interface Props {
  url: string
  title?: string
}

export function PdfPreview({ url, title }: Props) {
  const [blobUrl, setBlobUrl] = useState<string | null>(null)
  const [error, setError] = useState(false)

  useEffect(() => {
    const ac = new AbortController()
    let objectUrl: string | null = null

    setBlobUrl(null)
    setError(false)

    async function load() {
      try {
        const token = useAuthStore.getState().token
        const resolvedUrl = url.startsWith("http") ? url : `${getBaseUrl()}${url}`
        const res = await fetch(resolvedUrl, {
          credentials: "include",
          headers: token ? { Authorization: `Bearer ${token}` } : {},
          signal: ac.signal,
        })
        if (!res.ok) throw new Error(`${res.status}`)
        const blob = await res.blob()
        if (ac.signal.aborted) return
        objectUrl = URL.createObjectURL(blob)
        setBlobUrl(objectUrl)
      } catch {
        if (!ac.signal.aborted) setError(true)
      }
    }

    load()
    return () => {
      ac.abort()
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [url])

  if (error) {
    return (
      <div className="flex h-full items-center justify-center gap-2 text-sm text-[hsl(var(--muted-foreground))]">
        <FileWarning size={16} />
        <span>PDF 加载失败</span>
      </div>
    )
  }

  if (!blobUrl) {
    return (
      <div className="flex h-full items-center justify-center">
        <Loader2 size={20} className="animate-spin text-[hsl(var(--muted-foreground))]" />
      </div>
    )
  }

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-1 border-b px-2 py-1">
        <div className="flex-1" />
        <a
          href={blobUrl}
          download={title}
          className="flex items-center gap-1 rounded px-2 py-1 text-[11px] text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
        >
          <Download size={12} />
          下载
        </a>
        <a
          href={blobUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="flex items-center gap-1 rounded px-2 py-1 text-[11px] text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
        >
          <ExternalLink size={12} />
          新窗口
        </a>
      </div>
      <div className="min-h-0 flex-1">
        <iframe
          src={blobUrl}
          title="PDF 预览"
          className="h-full w-full border-0"
        />
      </div>
    </div>
  )
}
