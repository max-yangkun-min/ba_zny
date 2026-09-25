import { isToolUiCard, type ToolUiCard } from "@blade-hq/agent-client/internal"
import { LOOPBACK_HOSTS } from "./loopback"

// 卡片判定（实例、守卫、可见性、身份、终态）统一由 @blade-hq/agent-client 的
// shared/tool-ui-card 提供，这里只保留浏览器特有的地址改写。判定逻辑不许各写一份。
export type UiMeta = ToolUiCard

export const isUiMeta: (value: unknown) => value is UiMeta = isToolUiCard

/** 工具界面给的本机地址换成当前页面的主机名（沙盒端口经同一主机访问）。 */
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
