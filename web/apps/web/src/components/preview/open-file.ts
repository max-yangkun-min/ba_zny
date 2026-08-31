import type { PreviewTarget } from "@/agent"
import { resolveSessionFilePreviewTarget } from "@/agent"

type PushArtifact = (target: PreviewTarget, source: "user" | "system") => void

/** 只被文件树点击这类用户直接交互调用（见各调用方），传给 pushArtifact 的 source 固定是 "user"。 */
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

    pushArtifact(target, "user")
  } catch {
    /* file may not exist */
  }
}
