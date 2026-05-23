import type { PreviewTarget } from "@blade-hq/agent-kit/react"
import { resolveSessionFilePreviewTarget } from "@blade-hq/agent-kit/react"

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
