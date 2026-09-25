import type { ToolCallInfo } from "@blade-hq/agent-client/internal"

type ScrollContainer = Pick<HTMLElement, "scrollHeight" | "scrollTop">

export function shouldFollowWritePreview(
  toolName: string,
  status: ToolCallInfo["status"],
) {
  return toolName === "Write" && status === "pending"
}

export function scrollWritePreviewToLatest(preview: ScrollContainer) {
  preview.scrollTop = preview.scrollHeight
}
