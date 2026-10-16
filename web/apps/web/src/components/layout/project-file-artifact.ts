import { resolveTextPreviewType } from "@/agent/lib/session-file-preview"
import type { PreviewTarget } from "@/agent/stores/ui-store"

export function buildProjectFileArtifact(
  filePath: string,
  content: string,
  revision: number,
  type?: PreviewTarget["type"],
): PreviewTarget {
  const title = filePath.split("/").filter(Boolean).at(-1) || filePath || "文件"
  return {
    type: type ?? resolveTextPreviewType(title),
    content,
    title,
    key: filePath,
    revision,
  }
}
