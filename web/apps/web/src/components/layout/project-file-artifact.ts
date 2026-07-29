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
    // Project file events and the later session artifact describe the same
    // workspace file. Sharing its path as identity lets the persisted artifact
    // replace the provisional streaming preview instead of opening a duplicate.
    key: filePath,
    revision,
  }
}
