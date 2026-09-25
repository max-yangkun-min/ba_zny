import { sessionsApi, useUiStore } from "@/agent"
import { useQuery } from "@tanstack/react-query"
import { useCallback, useEffect, useRef } from "react"
import {
  decideFilePanelLayout,
  FILE_PANEL_AUTO_OPEN_THRESHOLD,
  shouldHandleWorkspaceChange,
  type SessionFileState,
  type SessionLayoutTrigger,
} from "./session-layout-policy"

interface WorkspaceFilesChangedDetail {
  sessionId?: string
  filePath?: string
}

interface LayoutRuntimeState {
  sessionId: string | null
  initialized: boolean
  /** 文件区已因超过阈值自动展开过；此后文件事件不再改布局（需求 10.5）。 */
  autoOpenHandled: boolean
}

const INITIAL_RUNTIME_STATE: LayoutRuntimeState = {
  sessionId: null,
  initialized: false,
  autoOpenHandled: false,
}

/**
 * 聊天页文件区的自动开合（需求 10：文件多时自动展开，少量产出不打扰布局）。
 *
 * 只在单列布局（AppShell 的 `isCompactScreen`，768–900px）下生效：单列时文件区与聊天列
 * 二选一显示。双列时文件区保持当前开合，跨会话沿用，不做自动判定——这是桌面端一直以来
 * 的实际行为（#3096）。
 */
export function useSessionLayoutController(sessionId: string | null, singleColumn: boolean) {
  const setUserAdjustedFiles = useUiStore((state) => state.setUserAdjustedFiles)
  const setRightPanelCollapsed = useUiStore((state) => state.setRightPanelCollapsed)
  const setActiveRightTab = useUiStore((state) => state.setActiveRightTab)
  const forceAutoJumpOffForCollapse = useUiStore((state) => state.forceAutoJumpOffForCollapse)
  const restoreAutoJumpIfForcedOff = useUiStore((state) => state.restoreAutoJumpIfForcedOff)
  const runtimeRef = useRef<LayoutRuntimeState>(INITIAL_RUNTIME_STATE)

  const fileQuery = useQuery({
    queryKey: ["file-tree", sessionId, "."],
    queryFn: () => sessionsApi.listDir(sessionId!, "."),
    enabled: Boolean(sessionId) && singleColumn,
  })

  const applyLayout = useCallback(
    (fileState: SessionFileState, fileCount: number, trigger: SessionLayoutTrigger) => {
      const uiStoreState = useUiStore.getState()
      const decision = decideFilePanelLayout({
        fileState,
        fileCount,
        trigger,
        userAdjustedFiles: uiStoreState.userAdjustedFiles,
      })
      if (decision === "preserve") return
      if (decision === "expanded") {
        setActiveRightTab("preview")
        // 折叠期间到达的产物都以 activate:false 入库（只标未读）；自动展开时
        // 定位到最新未读文件，否则打开后停在旧文件上、触发展开的新文件反而看不到。
        if (uiStoreState.rightPanelAutoJump) {
          uiStoreState.activateLatestUnreadArtifact()
          uiStoreState.clearRightPanelTabUnread("files")
        }
        runtimeRef.current.autoOpenHandled = true
      }
      setRightPanelCollapsed(decision === "collapsed")
    },
    [setActiveRightTab, setRightPanelCollapsed],
  )

  useEffect(() => {
    runtimeRef.current = { ...INITIAL_RUNTIME_STATE, sessionId }
  }, [sessionId])

  useEffect(() => {
    if (!sessionId || runtimeRef.current.initialized || fileQuery.isLoading) return
    // 进入会话那一刻是双列就不再补做「进入会话」判定，之后缩成单列只按文件变化判定。
    runtimeRef.current.initialized = true
    if (!singleColumn) return

    const fileCount = fileQuery.data?.length ?? 0
    const fileState: SessionFileState = fileQuery.isError
      ? "error"
      : fileCount > 0
        ? "present"
        : "empty"
    applyLayout(fileState, fileCount, "enter-session")
  }, [applyLayout, fileQuery.data, fileQuery.isError, fileQuery.isLoading, sessionId, singleColumn])

  useEffect(() => {
    if (!singleColumn || !runtimeRef.current.initialized || !fileQuery.data) return
    const fileCount = fileQuery.data.length
    applyLayout(fileCount > 0 ? "present" : "empty", fileCount, "viewport-change")
  }, [applyLayout, fileQuery.data, singleColumn])

  useEffect(() => {
    if (!singleColumn) return
    const handleWorkspaceFilesChanged = (event: Event) => {
      const detail = (event as CustomEvent<WorkspaceFilesChangedDetail>).detail
      const runtime = runtimeRef.current
      if (
        !shouldHandleWorkspaceChange({
          activeSessionId: sessionId,
          changedSessionId: detail?.sessionId ?? null,
          autoOpenHandled: runtime.autoOpenHandled,
        })
      ) {
        return
      }

      void fileQuery.refetch().then((result) => {
        if (runtimeRef.current.sessionId !== sessionId || runtimeRef.current.autoOpenHandled) return
        const fileCount = result.data?.length ?? 0
        // 未过阈值时留给文件交付卡片提示，不动布局。
        if (fileCount <= FILE_PANEL_AUTO_OPEN_THRESHOLD) return
        applyLayout("present", fileCount, "files-changed")
      })
    }

    window.addEventListener("blade:workspace-files-changed", handleWorkspaceFilesChanged)
    return () => {
      window.removeEventListener("blade:workspace-files-changed", handleWorkspaceFilesChanged)
    }
  }, [applyLayout, fileQuery, sessionId, singleColumn])

  const handleRightPanelCollapsedChange = useCallback(
    (collapsed: boolean, source: "user" | "system") => {
      if (source !== "user") return
      setUserAdjustedFiles(true)
      // 收起时记住用户当下的选择再强制关闭，避免隐藏面板期间产物事件抢焦点；
      // 展开时只有自动跳转确实是被这次折叠强制关掉的才恢复，不是的话（比如
      // 用户在设置里显式关掉）不碰它。
      if (collapsed) {
        forceAutoJumpOffForCollapse()
      } else {
        restoreAutoJumpIfForcedOff()
      }
    },
    [forceAutoJumpOffForCollapse, restoreAutoJumpIfForcedOff, setUserAdjustedFiles],
  )

  return { handleRightPanelCollapsedChange }
}
