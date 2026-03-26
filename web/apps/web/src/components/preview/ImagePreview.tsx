import { getBaseUrl, useAuthStore } from "@agent/core"
import { ImageOff, Loader2 } from "lucide-react"
import { useEffect, useState } from "react"

export function ImagePreview({ src }: { src: string }) {
  const [blobUrl, setBlobUrl] = useState<string | null>(null)
  const [error, setError] = useState(false)

  useEffect(() => {
    const ac = new AbortController()
    let objectUrl: string | null = null

    // Reset state on src change
    setBlobUrl(null)
    setError(false)

    async function load() {
      try {
        const token = useAuthStore.getState().token
        const url = src.startsWith("http") ? src : `${getBaseUrl()}${src}`
        const res = await fetch(url, {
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
  }, [src])

  if (error) {
    return (
      <div className="flex h-full items-center justify-center gap-2 text-sm text-[hsl(var(--muted-foreground))]">
        <ImageOff size={16} />
        <span>图片加载失败</span>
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
    <div className="flex h-full items-center justify-center p-4">
      <img src={blobUrl} alt="Preview" className="max-h-full max-w-full object-contain" />
    </div>
  )
}
