import type { BladeClient, SessionPlugin } from "@blade-hq/agent-client/internal"
import { Puzzle } from "lucide-react"
import { useEffect, useState } from "react"

export interface SessionPluginIconProps {
  client: BladeClient
  /**
   * 会话内已准备的包。传 `null` 时改用账号级目录图标（`/api/plugins/{name}/icon`），
   * 这样首页这种还没有会话的地方也能显示包内图标。
   */
  sessionId: string | null
  plugin: Pick<SessionPlugin, "name" | "icon">
  /** 边长，默认 20。 */
  size?: number
  /**
   * 外框形状：`rounded`（默认，面板列表里的小方角）或 `circle`（触发器上的头像堆叠）。
   * 默认值不动，避免改到列表与第三方接入方的观感。
   */
  shape?: "rounded" | "circle"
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

function iconBlob(client: BladeClient, sessionId: string | null, name: string, token: string): Promise<Blob | null> {
  let blobCache = clientCaches.get(client)
  if (!blobCache) {
    blobCache = new Map()
    clientCaches.set(client, blobCache)
  }
  const key = sessionId ? `${sessionId}:${name}:${token}` : `account:${name}:${token}`
  const cached = blobCache.get(key)
  if (cached) return cached
  const pending = (sessionId
    ? client.sessions.fetchSessionPluginIcon(sessionId, name)
    : client.plugins.fetchIcon(name)
  ).catch(() => {
    // 失败不进缓存：网络抖动或插件刚准备好时，下次挂载应该能重试。
    blobCache?.delete(key)
    return null
  })
  if (blobCache.size >= BLOB_CACHE_LIMIT) blobCache.clear()
  blobCache.set(key, pending)
  return pending
}

/** Package-local plugin icon, with a stable generic placeholder. */
export function SessionPluginIcon({ client, sessionId, plugin, size = 20, shape = "rounded", className }: SessionPluginIconProps) {
  const [url, setUrl] = useState<string | null>(null)
  const token = plugin.icon

  useEffect(() => {
    setUrl(null)
    if (!token) return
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

  const frame = `flex shrink-0 items-center justify-center overflow-hidden ${shape === "circle" ? "rounded-full" : "rounded"} ${className ?? ""}`
  const frameStyle = { width: size, height: size }
  if (!url) {
    return (
      <span className={`${frame} bg-[hsl(var(--muted))] text-[hsl(var(--muted-foreground))]`} style={frameStyle} data-plugin-icon="placeholder">
        <Puzzle aria-hidden size={Math.round(size * 0.7)} />
      </span>
    )
  }
  return (
    <span className={frame} style={frameStyle} data-plugin-icon="image">
      {/* Decorative: the plugin name next to it carries the meaning. */}
      <img src={url} alt="" aria-hidden className="h-full w-full object-cover" onError={() => setUrl(null)} />
    </span>
  )
}
