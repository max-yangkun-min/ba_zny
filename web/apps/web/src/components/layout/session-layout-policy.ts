export type SessionViewport = "wide" | "narrow"

export type SessionFileState = "loading" | "empty" | "present" | "error"

export type SessionLayoutTrigger = "enter-session" | "files-changed" | "viewport-change"

/**
 * 文件区自动展开的数量阈值（需求 10）：
 * 少量产出（如单个 hello.py）只在对话内给文件交付卡片，不打扰布局；
 * 超过阈值（做 PPT、写前后端工程等）才自动展开文件区。
 */
export const FILE_PANEL_AUTO_OPEN_THRESHOLD = 3

export interface SessionLayoutInput {
  viewport: SessionViewport
  fileState: SessionFileState
  /** 工作空间根目录的可见条目数（目录计 1）。 */
  fileCount: number
  trigger: SessionLayoutTrigger
  userAdjustedSidebar: boolean
  userAdjustedFiles: boolean
}

export interface SessionLayoutDecision {
  sidebar: "expanded" | "rail" | "preserve"
  files: "expanded" | "collapsed" | "preserve"
}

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

export function decideSessionLayout({
  viewport,
  fileState,
  fileCount,
  trigger,
  userAdjustedSidebar,
  userAdjustedFiles,
}: SessionLayoutInput): SessionLayoutDecision {
  if (fileState === "loading") {
    return { sidebar: "preserve", files: "preserve" }
  }

  const shouldExpandFiles =
    fileState === "present" && fileCount > FILE_PANEL_AUTO_OPEN_THRESHOLD

  const files: SessionLayoutDecision["files"] = userAdjustedFiles
    ? "preserve"
    : shouldExpandFiles
      ? "expanded"
      : trigger === "enter-session"
        ? "collapsed"
        : // 会话中少量新文件：不折叠也不展开（可能是用户点卡片打开的），交给卡片提示。
          "preserve"

  const sidebar: SessionLayoutDecision["sidebar"] = userAdjustedSidebar
    ? "preserve"
    : viewport === "narrow" && shouldExpandFiles
      ? "rail"
      : trigger === "files-changed"
        ? "preserve"
        : "expanded"

  return { sidebar, files }
}
