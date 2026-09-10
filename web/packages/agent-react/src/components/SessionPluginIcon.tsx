import type { BladeClient, SessionPlugin } from "@blade-hq/agent-client"
import { Puzzle } from "lucide-react"
import { useEffect, useState } from "react"

export interface SessionPluginIconProps {
  client: BladeClient
  sessionId: string
  plugin: Pick<SessionPlugin, "name" | "icon">
  className?: string
}

export interface SessionPluginLabelProps {
  plugin: Pick<SessionPlugin, "name" | "display_name">
}

/**
 * Business name for a plugin, falling back to the technical ID.
 *
 * The ID stays authoritative for paths, authorization, caching and calls; this
 * helper only decides what a user reads. Keep it shared — one place decides.
 */
export function sessionPluginLabel(plugin: Pick<SessionPlugin, "name" | "display_name">): string {
  const display = typeof plugin.display_name === "string" ? plugin.display_name.trim() : ""
  return display || plugin.name
}

// Icons are immutable per (session, plugin, content token), so a small blob
// cache avoids refetching them on every remount. Object URLs are deliberately
// not cached: each mount owns and releases its own.
const clientCaches = new WeakMap<BladeClient, Map<string, Promise<Blob | null>>>()
const BLOB_CACHE_LIMIT = 64

function iconBlob(client: BladeClient, sessionId: string, name: string, token: string): Promise<Blob | null> {
  let blobCache = clientCaches.get(client)
  if (!blobCache) {
    blobCache = new Map()
    clientCaches.set(client, blobCache)
  }
  const key = `${sessionId}:${name}:${token}`
  const cached = blobCache.get(key)
  if (cached) return cached
  const pending = client.sessions
    .fetchSessionPluginIcon(sessionId, name)
    .catch(() => {
      // 失败不进缓存：网络抖动或插件刚准备好时，下次挂载应该能重试。
      blobCache?.delete(key)
      return null
    })
  if (blobCache.size >= BLOB_CACHE_LIMIT) blobCache.clear()
  blobCache.set(key, pending)
  return pending
}

/** Package-local plugin icon, with a stable generic placeholder. */
export function SessionPluginIcon({ client, sessionId, plugin, className }: SessionPluginIconProps) {
  const [url, setUrl] = useState<string | null>(null)
  const token = plugin.icon

  useEffect(() => {
    setUrl(null)
    if (!token || !sessionId) return
    let alive = true
    let objectUrl: string | null = null
    void iconBlob(client, sessionId, plugin.name, token).then((blob) => {
      if (!alive || !blob) return
      objectUrl = URL.createObjectURL(blob)
      setUrl(objectUrl)
    })
    return () => {
      alive = false
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [client, sessionId, plugin.name, token])

  const frame = `flex h-5 w-5 shrink-0 items-center justify-center overflow-hidden rounded ${className ?? ""}`
  if (!url) {
    return (
      <span className={`${frame} bg-[hsl(var(--muted))] text-[hsl(var(--muted-foreground))]`} data-plugin-icon="placeholder">
        <Puzzle aria-hidden className="h-3.5 w-3.5" />
      </span>
    )
  }
  return (
    <span className={frame} data-plugin-icon="image">
      {/* Decorative: the plugin name next to it carries the meaning. */}
      <img src={url} alt="" aria-hidden className="h-full w-full object-cover" onError={() => setUrl(null)} />
    </span>
  )
}
