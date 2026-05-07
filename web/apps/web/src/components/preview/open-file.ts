import type { PreviewTarget } from "@agent/core"
import { resolveSessionFilePreviewTarget } from "@agent/core"

type PushArtifact = (target: PreviewTarget) => void

export async function openFileInPreview(
  sessionId: string,
  filePath: string,
  fileName: string,
  pushArtifact: PushArtifact,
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
