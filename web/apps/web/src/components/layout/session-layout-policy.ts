export type SessionViewport = "wide" | "narrow"

export type SessionFileState = "loading" | "empty" | "present" | "error"

export type SessionLayoutTrigger = "enter-session" | "first-file" | "viewport-change"

export interface SessionLayoutInput {
  viewport: SessionViewport
  fileState: SessionFileState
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
  firstFileHandled: boolean
}

export function shouldHandleWorkspaceChange({
  activeSessionId,
  changedSessionId,
  firstFileHandled,
}: WorkspaceChangeInput) {
  return Boolean(activeSessionId && activeSessionId === changedSessionId && !firstFileHandled)
}

export function decideSessionLayout({
  viewport,
  fileState,
  userAdjustedSidebar,
  userAdjustedFiles,
}: SessionLayoutInput): SessionLayoutDecision {
  if (fileState === "loading") {
    return { sidebar: "preserve", files: "preserve" }
  }

  const hasFiles = fileState === "present"

  return {
    sidebar: userAdjustedSidebar
      ? "preserve"
      : viewport === "narrow" && hasFiles
        ? "rail"
        : "expanded",
    files: userAdjustedFiles ? "preserve" : hasFiles ? "expanded" : "collapsed",
  }
}
