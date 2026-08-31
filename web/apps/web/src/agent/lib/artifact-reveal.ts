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
  options?: { revealWhenCollapsed?: boolean; silentUpdate?: boolean },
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

  // 同一次编辑操作里，第一片内容之后的后续流式更新只刷新内容，不重新抢占页签
  // 焦点——不然用户手动切到别的页签，下一片流式内容一到又把人拽回预览页，
  // 跟"文件被反复重新打开"体感一样烦（调用方按服务端 content_delta 标记判断
  // 是不是这次操作的后续片段，见 RightPanel.tsx revealAgentBoardFileOp）。
  //
  // 但"沉默"的前提是这个客户端本地已经揭示过这个文件——中途刷新页面/新开
  // 面板订阅时，流式写入可能已经在进行中，服务端的 content_delta 早就是
  // true 了，这个客户端却从没见过它。这种情况下不能真沉默（沉默 = artifact
  // 不在 uiStore.artifacts 里、直接 return，等于永远不揭示），落到下面走
  // 完整揭示逻辑，把它当"我第一次看到"处理（见 review）。
  if (options?.silentUpdate) {
    const isOpen = uiStore.artifacts.some(
      (artifact) => (artifact.key ?? artifact.title) === artifactKey,
    )
    if (isOpen) {
      uiStore.upsertArtifact(target, { reveal: false, activate: false })
      return
    }
  }

  // 面板已展开时才自动跳转到最新文件；面板折叠时不强制弹开——
  // 是否展开由布局控制器按文件数量阈值决定（需求 10），少量产出只给交付卡片。
  const canReveal = options?.revealWhenCollapsed || !uiStore.rightPanelCollapsed
  if (uiStore.rightPanelAutoJump && canReveal) {
    uiStore.clearRightPanelTabUnread("files")
    uiStore.clearPreviewArtifactUnread(artifactKey)
    uiStore.setActiveRightTab("preview")
    uiStore.pushArtifact(target, "system")
  } else {
    uiStore.upsertArtifact(target, { reveal: false, activate: false })
    uiStore.markRightPanelTabUnread("files")
    uiStore.markPreviewArtifactUnread(artifactKey)
  }
}
