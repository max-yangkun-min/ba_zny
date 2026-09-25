import {
  buildToolUiCardKey,
  isAppDevToolUiCard,
  resolveToolUiCardContent,
} from "@blade-hq/agent-client/internal"
import type { UiMeta } from "@blade-hq/agent-react/internal"
import type { PreviewTarget } from "../stores/ui-store"
import { toSessionRelativeFilePath } from "./session-file-preview"

export { isUiMeta, resolveBrowserResourceUri, type UiMeta } from "@blade-hq/agent-react/internal"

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
