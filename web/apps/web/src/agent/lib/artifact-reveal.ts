import { type PreviewTarget, useUiStore } from "../stores/ui-store"
import { isUserReadableFile } from "./session-file-preview"

export function revealWorkspaceArtifact(
  target: PreviewTarget,
  artifactKey: string,
  options?: { silentUpdate?: boolean },
) {
  const uiStore = useUiStore.getState()

  if (!isUserReadableFile(artifactKey)) {
    const isOpen = uiStore.artifacts.some(
      (artifact) => (artifact.key ?? artifact.title) === artifactKey,
    )
    if (isOpen) {
      uiStore.upsertArtifact(target, { reveal: false, activate: false })
    }
    return
  }

  if (options?.silentUpdate) {
    const isOpen = uiStore.artifacts.some(
      (artifact) => (artifact.key ?? artifact.title) === artifactKey,
    )
    if (isOpen) {
      uiStore.upsertArtifact(target, { reveal: false, activate: false })
      return
    }
  }

  const canReveal = uiStore.filePreviewVisible && !uiStore.rightPanelCollapsed
  if (uiStore.rightPanelAutoJump && canReveal) {
    uiStore.clearRightPanelTabUnread("files")
    uiStore.clearPreviewArtifactUnread(artifactKey)
    uiStore.upsertArtifact(target, { reveal: false, activate: true })
  } else {
    uiStore.upsertArtifact(target, { reveal: false, activate: false })
    uiStore.markRightPanelTabUnread("files")
    uiStore.markPreviewArtifactUnread(artifactKey)
  }
}
