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
  /** Also accepts the package data image returned by the connector catalog. */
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
  const inlineIcon = token && /^data:image\/(?:png|jpeg|gif|webp);base64,/.test(token) ? token : null

  useEffect(() => {
    setUrl(null)
    if (!token || inlineIcon) return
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
  }, [client, sessionId, plugin.name, token, inlineIcon])

  const frame = `flex shrink-0 items-center justify-center overflow-hidden ${shape === "circle" ? "rounded-full" : "rounded"} ${className ?? ""}`
  const frameStyle = { width: size, height: size }
  const source = url === "" ? null : inlineIcon ?? url
  if (!source) {
    return (
      <span className={`${frame} bg-[hsl(var(--muted))] text-[hsl(var(--muted-foreground))]`} style={frameStyle} data-plugin-icon="placeholder">
        <Puzzle aria-hidden size={Math.round(size * 0.7)} />
      </span>
    )
  }
  return (
    <span className={frame} style={frameStyle} data-plugin-icon="image">
      <img src={source} alt="" aria-hidden className="h-full w-full object-cover" onError={() => setUrl("")} />
    </span>
  )
}
