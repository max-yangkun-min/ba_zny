import { type PreviewTarget, useUiStore } from "../stores/ui-store"
import { isUserReadableFile } from "./session-file-preview"

/**
 * 智能体写入文件时的文件页签策略：只有用户能直接阅读的文件（文档、表格、网页、
 * 图片等）才自动新增页签；代码、配置这类文件不打扰用户，只有用户已经打开它时
 * 才静默刷新内容。
 */
export function revealWorkspaceArtifact(
  target: PreviewTarget,
  artifactKey: string,
  options?: { revealWhenCollapsed?: boolean },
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

  // 面板已展开时才自动跳转到最新文件；面板折叠时不强制弹开——
  // 是否展开由布局控制器按文件数量阈值决定（需求 10），少量产出只给交付卡片。
  const canReveal = options?.revealWhenCollapsed || !uiStore.rightPanelCollapsed
  if (uiStore.rightPanelAutoJump && canReveal) {
    uiStore.clearRightPanelTabUnread("files")
    uiStore.clearPreviewArtifactUnread(artifactKey)
    uiStore.setActiveRightTab("preview")
    uiStore.pushArtifact(target)
  } else {
    uiStore.upsertArtifact(target, { reveal: false, activate: false })
    uiStore.markRightPanelTabUnread("files")
    uiStore.markPreviewArtifactUnread(artifactKey)
  }
}
