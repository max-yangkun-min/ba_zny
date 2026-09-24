import {
  buildToolUiCardKey,
  resolveToolUiCardContent,
  isAppDevToolUiCard,
  isToolUiCard,
  type ToolUiCard,
} from "@blade-hq/agent-client/internal"
import type { PreviewTarget } from "../stores/ui-store"
import { toSessionRelativeFilePath } from "./session-file-preview"

// 卡片判定（实例、守卫、可见性、身份、终态）统一由 @blade-hq/agent-client 的
// shared/tool-ui-card 提供，本文件只保留浏览器特有的地址改写。判定逻辑不许各写一份。
export type UiMeta = ToolUiCard

export const isUiMeta: (value: unknown) => value is UiMeta = isToolUiCard

/** 实时推送、历史预览按钮和资源列表共用文件身份，和文件树/自动预览去重。 */
export function buildToolUiPreviewTarget(
  ui: UiMeta,
  toolCallId: string,
  sessionId: string,
): (PreviewTarget & { key: string }) | null {
  const resolved = resolveToolUiCardContent(ui)
  if (!resolved) return null
  const sourcePath = resolved.type !== "resource-uri" && ui.sourcePath
    ? toSessionRelativeFilePath(sessionId, ui.sourcePath)
    : undefined
  return {
    ...resolved,
    title: ui.title ?? sourcePath?.split("/").pop() ?? "工具预览",
    key: buildToolUiCardKey(toolCallId, resolved.type, resolved.content, sourcePath),
    bridgeSessionId: sessionId,
    ...(resolved.type === "resource-file" ? { content: sourcePath ?? resolved.content, revision: Date.now() } : {}),
  }
}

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
