import type { PreviewTarget } from "../stores/ui-store"

export function buildToolPreviewKey(
  content: string,
  type: PreviewTarget["type"],
  toolCallId: string,
) {
  if (type === "resource-uri") {
    return `tool-preview-uri:${content}`
  }
  return `tool-preview:${toolCallId}`
}
