/**
 * 嵌在父页面里时，收下一次工作空间消息。
 * 镜像里只有模式表和侧栏槽位，不写现场网址。没有这条消息时槽位不画。
 */

import { useSyncExternalStore } from "react"

export type EmbedSpaceMode = "chat" | "workspace" | "admin" | "general-admin"

export type EmbedSpaceState = {
  mode: EmbedSpaceMode
  dev: string
  admin: string
}

export type EmbedSpaceItem = {
  key: "ai" | "dev" | "admin"
  label: string
  href: string
}

const MODES: readonly EmbedSpaceMode[] = ["chat", "workspace", "admin", "general-admin"]

const VISIBLE: Record<EmbedSpaceMode, Array<EmbedSpaceItem["key"]>> = {
  chat: ["ai"],
  workspace: ["ai", "dev"],
  admin: ["ai", "dev", "admin"],
  "general-admin": ["ai", "admin"],
}

const LABELS: Record<EmbedSpaceItem["key"], string> = {
  ai: "AI对话",
  dev: "开发空间",
  admin: "管理空间",
}

let current: EmbedSpaceState | null = null
const listeners = new Set<() => void>()

function isMode(value: unknown): value is EmbedSpaceMode {
  return typeof value === "string" && (MODES as readonly string[]).includes(value)
}

/** 只接受 http(s)。空字符串表示该按钮不跳转。相对地址和脚本地址丢掉。 */
export function usableSpaceUrl(value: string): string {
  const text = value.trim()
  if (!text || text.length > 2048) return ""
  if (/[\u0000-\u0020<>"'`]/.test(text)) return ""
  try {
    const url = new URL(text)
    if (url.protocol !== "http:" && url.protocol !== "https:") return ""
  } catch {
    return ""
  }
  return text
}

export function parseEmbedSpaceMessage(data: unknown): EmbedSpaceState | null {
  if (!data || typeof data !== "object") return null
  const record = data as { type?: unknown; mode?: unknown; dev?: unknown; admin?: unknown }
  if (record.type !== "blade-embed-space" || !isMode(record.mode)) return null
  if (record.dev != null && typeof record.dev !== "string") return null
  if (record.admin != null && typeof record.admin !== "string") return null
  return {
    mode: record.mode,
    dev: usableSpaceUrl(typeof record.dev === "string" ? record.dev : ""),
    admin: usableSpaceUrl(typeof record.admin === "string" ? record.admin : ""),
  }
}

/** 模式表。AI对话不带地址。开发空间、管理空间用消息里的地址，空地址不跳转。 */
export function embedSpaceItems(entry: EmbedSpaceState | null): EmbedSpaceItem[] {
  if (!entry) return []
  return VISIBLE[entry.mode].map((key) => ({
    key,
    label: LABELS[key],
    href: key === "dev" ? entry.dev : key === "admin" ? entry.admin : "",
  }))
}

function hintedParentOrigin(): string {
  try {
    const params = new URLSearchParams(window.location.search)
    const hinted = params.get("embed_parent") || params.get("parent") || ""
    if (!hinted) return ""
    const origin = new URL(hinted, window.location.href).origin
    if (origin && origin !== "null") return origin
  } catch {
    return ""
  }
  return ""
}

function publish(next: EmbedSpaceState) {
  if (current && current.mode === next.mode && current.dev === next.dev && current.admin === next.admin) return
  current = next
  for (const listener of listeners) listener()
}

export function installEmbedSpaceEntry() {
  if (window.parent === window) return
  const expected = hintedParentOrigin()
  window.addEventListener("message", (event) => {
    if (event.source !== window.parent) return
    if (expected && event.origin !== expected) return
    const next = parseEmbedSpaceMessage(event.data)
    if (next) publish(next)
  })
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function useEmbedSpaceEntry(): EmbedSpaceState | null {
  return useSyncExternalStore(subscribe, () => current, () => null)
}
