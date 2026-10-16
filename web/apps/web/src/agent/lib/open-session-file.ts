import type { PreviewTarget } from "../stores/ui-store"
import { resolveSessionFilePreviewTarget } from "./session-file-preview"

export async function openSessionFileInPreview(
  sessionId: string,
  filePath: string,
  fileName: string,
  pushArtifact: (target: PreviewTarget, source: "user" | "system") => void,
  shouldOpen: () => boolean = () => true,
): Promise<boolean> {
  try {
    const target = await resolveSessionFilePreviewTarget(sessionId, filePath, fileName)
    if (!shouldOpen()) {
      return false
    }
    pushArtifact(target, "user")
    return true
  } catch {
    return false
  }
}
