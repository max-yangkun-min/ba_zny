import type { PreviewTarget } from "../stores/ui-store"
import { resolveSessionFilePreviewTarget } from "./session-file-preview"

export async function openSessionFileInPreview(
  sessionId: string,
  filePath: string,
  fileName: string,
  pushArtifact: (target: PreviewTarget) => void,
  shouldOpen: () => boolean = () => true,
): Promise<void> {
  try {
    const target = await resolveSessionFilePreviewTarget(sessionId, filePath, fileName)
    if (!shouldOpen()) {
      return
    }
    pushArtifact(target)
  } catch {
    /* file may not exist */
  }
}
