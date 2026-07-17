import { useMediaQuery } from "@/hooks/use-media-query"
import { sessionsApi, useUiStore } from "@blade-hq/agent-kit/react"
import { useQuery } from "@tanstack/react-query"
import { useCallback, useEffect, useRef, useState } from "react"
import {
  decideSessionLayout,
  FILE_PANEL_AUTO_OPEN_THRESHOLD,
  shouldHandleWorkspaceChange,
  type SessionFileState,
  type SessionLayoutTrigger,
} from "./session-layout-policy"
import type { SidebarMode } from "./UnifiedShell"

interface WorkspaceFilesChangedDetail {
  sessionId?: string
  filePath?: string
}

interface LayoutRuntimeState {
  sessionId: string | null
  initialized: boolean
  /** 文件区已因超过阈值自动展开过；此后文件事件不再改布局（需求 10.5）。 */
  autoOpenHandled: boolean
  userAdjustedSidebar: boolean
  userAdjustedFiles: boolean
}

const INITIAL_RUNTIME_STATE: LayoutRuntimeState = {
  sessionId: null,
  initialized: false,
  autoOpenHandled: false,
  userAdjustedSidebar: false,
  userAdjustedFiles: false,
}

export function useSessionLayoutController(sessionId: string | null) {
  const isNarrow = useMediaQuery("(max-width: 1359px)")
  const [sidebarMode, setSidebarMode] = useState<SidebarMode>("expanded")
  const rightPanelCollapsed = useUiStore((state) => state.rightPanelCollapsed)
  const setRightPanelCollapsed = useUiStore((state) => state.setRightPanelCollapsed)
  const setActiveRightTab = useUiStore((state) => state.setActiveRightTab)
  const setRightPanelAutoJump = useUiStore((state) => state.setRightPanelAutoJump)
  const runtimeRef = useRef<LayoutRuntimeState>(INITIAL_RUNTIME_STATE)
  // 折叠文件区时暂存用户当下的「自动跳转」选择，重新展开或切会话时按此恢复。
  // forcedOff 标记当前的"关"是折叠强制的而非用户显式选择——只有这种状态才需要恢复，
  // 用户的显式开关跨会话保留。
  const stashedAutoJumpRef = useRef(true)
  const autoJumpForcedOffRef = useRef(false)

  const fileQuery = useQuery({
    queryKey: ["file-tree", sessionId, "."],
    queryFn: () => sessionsApi.listDir(sessionId!, "."),
    enabled: Boolean(sessionId),
  })

  const applyLayout = useCallback(
    (fileState: SessionFileState, fileCount: number, trigger: SessionLayoutTrigger) => {
      const runtime = runtimeRef.current
      const decision = decideSessionLayout({
        viewport: isNarrow ? "narrow" : "wide",
        fileState,
        fileCount,
        trigger,
        userAdjustedSidebar: runtime.userAdjustedSidebar,
        userAdjustedFiles: runtime.userAdjustedFiles,
      })

      if (decision.sidebar !== "preserve") {
        setSidebarMode(decision.sidebar)
      }
      if (decision.files !== "preserve") {
        if (decision.files === "expanded") {
          setActiveRightTab("preview")
          // 折叠期间到达的产物都以 activate:false 入库（只标未读）；自动展开时
          // 定位到最新未读文件，否则打开后停在旧文件上、触发展开的新文件反而看不到。
          const uiStore = useUiStore.getState()
          if (uiStore.rightPanelAutoJump) {
            uiStore.activateLatestUnreadArtifact()
            uiStore.clearRightPanelTabUnread("files")
          }
        }
        setRightPanelCollapsed(decision.files === "collapsed")
      }
      if (decision.files === "expanded") {
        runtimeRef.current.autoOpenHandled = true
      }
    },
    [isNarrow, setActiveRightTab, setRightPanelCollapsed],
  )

  useEffect(() => {
    stashedAutoJumpRef.current = useUiStore.getState().rightPanelAutoJump
    autoJumpForcedOffRef.current = false
    runtimeRef.current = {
      ...INITIAL_RUNTIME_STATE,
      sessionId,
    }
    setSidebarMode("expanded")
    setRightPanelCollapsed(true)

    return () => {
      // 离开会话：只解除"折叠强制关闭"的临时状态；用户显式的开关选择跨会话保留，
      // 不能像旧实现那样打回进入会话时的快照。
      if (autoJumpForcedOffRef.current) {
        setRightPanelAutoJump(stashedAutoJumpRef.current)
        autoJumpForcedOffRef.current = false
      }
    }
  }, [sessionId, setRightPanelAutoJump, setRightPanelCollapsed])

  useEffect(() => {
    if (!sessionId || runtimeRef.current.initialized || fileQuery.isLoading) return

    const fileCount = fileQuery.data?.length ?? 0
    const fileState: SessionFileState = fileQuery.isError
      ? "error"
      : fileCount > 0
        ? "present"
        : "empty"
    applyLayout(fileState, fileCount, "enter-session")
    runtimeRef.current.initialized = true
  }, [applyLayout, fileQuery.data, fileQuery.isError, fileQuery.isLoading, sessionId])

  useEffect(() => {
    const runtime = runtimeRef.current
    if (!runtime.initialized) return
    const fileCount = fileQuery.data?.length ?? 0
    applyLayout(fileCount > 0 ? "present" : "empty", fileCount, "viewport-change")
  }, [applyLayout, fileQuery.data])

  // 窄屏放不下三栏：不管文件区因何展开（交付卡片、顶栏按钮、自动布局），
  // 只要用户没手动锁定侧栏，就收成图标栏给预览让位。
  useEffect(() => {
    if (!isNarrow || rightPanelCollapsed) return
    if (runtimeRef.current.userAdjustedSidebar) return
    setSidebarMode("rail")
  }, [isNarrow, rightPanelCollapsed])

  useEffect(() => {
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
  }, [applyLayout, fileQuery, sessionId])

  const handleSidebarModeChange = useCallback((mode: SidebarMode, source: "user" | "system") => {
    setSidebarMode(mode)
    if (source === "user") {
      runtimeRef.current.userAdjustedSidebar = true
    }
  }, [])

  const handleRightPanelCollapsedChange = useCallback(
    (collapsed: boolean, source: "user" | "system") => {
      if (source !== "user") return
      runtimeRef.current.userAdjustedFiles = true
      if (collapsed) {
        // 收起时记住用户当下的选择再强制关闭，避免隐藏面板期间产物事件抢焦点。
        stashedAutoJumpRef.current = useUiStore.getState().rightPanelAutoJump
        autoJumpForcedOffRef.current = true
        setRightPanelAutoJump(false)
      } else {
        setRightPanelAutoJump(stashedAutoJumpRef.current)
        autoJumpForcedOffRef.current = false
      }
    },
    [setRightPanelAutoJump],
  )

  return {
    sidebarMode,
    handleSidebarModeChange,
    handleRightPanelCollapsedChange,
  }
}
