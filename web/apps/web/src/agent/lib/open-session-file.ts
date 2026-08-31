import type { PreviewTarget } from "../stores/ui-store"
import { resolveSessionFilePreviewTarget } from "./session-file-preview"

/**
 * 返回是否成功 push 了预览目标；调用方据此决定要不要切到全屏预览（失败则不切，避免空/旧预览）。
 * 这个函数只被文件树点击、抽屉点击这类用户直接交互调用（见各调用方），传给 pushArtifact
 * 的 source 固定是 "user"。
 */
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
    /* file may not exist */
    return false
  }
}
