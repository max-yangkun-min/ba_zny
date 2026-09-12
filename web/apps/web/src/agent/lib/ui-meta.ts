import {
  isAppDevToolUiCard,
  isToolUiCard,
  type ToolUiCard,
} from "@blade-hq/agent-client"

// 卡片判定（实例、守卫、可见性、身份、终态）统一由 @blade-hq/agent-client 的
// shared/tool-ui-card 提供，本文件只保留浏览器特有的地址改写。判定逻辑不许各写一份。
export type UiMeta = ToolUiCard

export const isUiMeta: (value: unknown) => value is UiMeta = isToolUiCard

export function isAppDevApplicationPreview(ui: UiMeta, isAppDev: boolean): boolean {
  return isAppDevToolUiCard(ui, isAppDev)
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"])

export function resolveBrowserResourceUri(
  value: string,
  browserHostname = typeof window === "undefined" ? "" : window.location.hostname,
): string {
  if (!browserHostname) return value
  try {
    const url = new URL(value)
    if (!LOOPBACK_HOSTS.has(url.hostname)) return value
    url.hostname = browserHostname
    return url.toString()
  } catch {
    return value
  }
}
