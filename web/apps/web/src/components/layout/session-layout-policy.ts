export type SessionFileState = "loading" | "empty" | "present" | "error"

export type SessionLayoutTrigger = "enter-session" | "files-changed" | "viewport-change"

/**
 * 文件区自动展开的数量阈值（需求 10）：
 * 少量产出（如单个 hello.py）只在对话内给文件交付卡片，不打扰布局；
 * 超过阈值（做 PPT、写前后端工程等）才自动展开文件区。
 */
export const FILE_PANEL_AUTO_OPEN_THRESHOLD = 3

export interface FilePanelLayoutInput {
  fileState: SessionFileState
  /** 工作空间根目录的可见条目数（目录计 1）。 */
  fileCount: number
  trigger: SessionLayoutTrigger
  userAdjustedFiles: boolean
}

export type FilePanelDecision = "expanded" | "collapsed" | "preserve"

export interface WorkspaceChangeInput {
  activeSessionId: string | null
  changedSessionId: string | null
  /** 文件区是否已因超过阈值自动展开过（此后不再自动改布局，见需求 10.5）。 */
  autoOpenHandled: boolean
}

export function shouldHandleWorkspaceChange({
  activeSessionId,
  changedSessionId,
  autoOpenHandled,
}: WorkspaceChangeInput) {
  return Boolean(activeSessionId && activeSessionId === changedSessionId && !autoOpenHandled)
}

export function decideFilePanelLayout({
  fileState,
  fileCount,
  trigger,
  userAdjustedFiles,
}: FilePanelLayoutInput): FilePanelDecision {
  if (fileState === "loading" || userAdjustedFiles) return "preserve"
  if (fileState === "present" && fileCount > FILE_PANEL_AUTO_OPEN_THRESHOLD) return "expanded"
  // 会话中少量新文件：不折叠也不展开（可能是用户点卡片打开的），交给卡片提示。
  return trigger === "enter-session" ? "collapsed" : "preserve"
}
