import { useMediaQuery } from "@/hooks/use-media-query"
import { sessionsApi, useUiStore } from "@/agent"
import { useQuery } from "@tanstack/react-query"
import { useCallback, useEffect, useRef } from "react"
import {
  decideSessionLayout,
  FILE_PANEL_AUTO_OPEN_THRESHOLD,
  shouldHandleWorkspaceChange,
  type SessionFileState,
  type SessionLayoutTrigger,
} from "./session-layout-policy"
import { useSidebarPreference } from "./use-sidebar-preference"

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

export function useSessionLayoutController(sessionId: string | null) {
  const isNarrow = useMediaQuery("(max-width: 1359px)")
  // sidebarMode 连同下面的 userAdjustedSidebar/userAdjustedFiles 都放在 useUiStore
  // 里，不用组件内部的 useState/useRef——切换会话时 ChatRouteBridge 会先卸载
  // AppShell 短暂展示"加载会话中..."再重新挂载目标会话，组件内部状态撑不过这次
  // 卸载/重挂载，用户刚手动收起的侧栏切一个会话就会被强制弹开（跟这个 store 里
  // 已有的 rightPanelCollapsed 同一个道理，只是这里之前漏了）。侧栏偏好本身的读写
  // 判定逻辑放在 useSidebarPreference 里，HomePage（新建对话页）也要用同一份，
  // 不在这里重复一遍。
  const {
    sidebarMode,
    desktopSidebarMode,
    desktopSidebarExpandedSize,
    setSidebarMode,
    handleSidebarModeChange,
    handleSidebarExpandedSizeChange,
  } = useSidebarPreference()
  const setUserAdjustedFiles = useUiStore((state) => state.setUserAdjustedFiles)
  const rightPanelCollapsed = useUiStore((state) => state.rightPanelCollapsed)
  const setRightPanelCollapsed = useUiStore((state) => state.setRightPanelCollapsed)
  const setActiveRightTab = useUiStore((state) => state.setActiveRightTab)
  const forceAutoJumpOffForCollapse = useUiStore((state) => state.forceAutoJumpOffForCollapse)
  const restoreAutoJumpIfForcedOff = useUiStore((state) => state.restoreAutoJumpIfForcedOff)
  const runtimeRef = useRef<LayoutRuntimeState>(INITIAL_RUNTIME_STATE)

  const fileQuery = useQuery({
    queryKey: ["file-tree", sessionId, "."],
    queryFn: () => sessionsApi.listDir(sessionId!, "."),
    enabled: Boolean(sessionId),
  })

  const applyLayout = useCallback(
    (fileState: SessionFileState, fileCount: number, trigger: SessionLayoutTrigger) => {
      const uiStoreState = useUiStore.getState()
      const decision = decideSessionLayout({
        viewport: isNarrow ? "narrow" : "wide",
        fileState,
        fileCount,
        trigger,
        userAdjustedSidebar: uiStoreState.userAdjustedSidebar,
        userAdjustedFiles: uiStoreState.userAdjustedFiles,
      })

      if (decision.sidebar !== "preserve") {
        setSidebarMode(decision.sidebar)
      }
      if (decision.files !== "preserve") {
        if (decision.files === "expanded") {
          setActiveRightTab("preview")
          // 折叠期间到达的产物都以 activate:false 入库（只标未读）；自动展开时
          // 定位到最新未读文件，否则打开后停在旧文件上、触发展开的新文件反而看不到。
          if (uiStoreState.rightPanelAutoJump) {
            uiStoreState.activateLatestUnreadArtifact()
            uiStoreState.clearRightPanelTabUnread("files")
          }
        }
        setRightPanelCollapsed(decision.files === "collapsed")
      }
      if (decision.files === "expanded") {
        runtimeRef.current.autoOpenHandled = true
      }
    },
    [isNarrow, setActiveRightTab, setRightPanelCollapsed, setSidebarMode],
  )

  useEffect(() => {
    const uiStoreState = useUiStore.getState()
    runtimeRef.current = {
      ...INITIAL_RUNTIME_STATE,
      sessionId,
    }
    // 用户已经手动调整过的维度不跟着切会话重置——userAdjustedSidebar/
    // userAdjustedFiles 存在 store 里、跨会话保留，这里只在用户还没手动碰过时
    // 才回到默认布局。stashedAutoJump 同理不在这里捕获快照：面板本身跨会话
    // 保留折叠态，暂存的自动跳转值也得跟着保留到用户真正重新展开面板那一刻，
    // 不能因为切了个会话就提前把自动跳转恢复回去——面板明明还是折叠的。
    if (!uiStoreState.userAdjustedSidebar) {
      setSidebarMode("expanded")
    }
    if (!uiStoreState.userAdjustedFiles) {
      setRightPanelCollapsed(true)
    }
  }, [sessionId, setRightPanelCollapsed, setSidebarMode])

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
  // 依赖里带上 sidebarMode 本身：UnifiedShell 退出手机抽屉模式（767px 那条线）
  // 时会按 desktopSidebarMode 把侧栏恢复成"expanded"，但 desktopSidebarMode
  // 只记用户显式选择，不知道这条 1359px 窄屏规则曾经把侧栏收成过 rail——
  // 两条断点线互不知情，恢复动作可能把它错误地重新展开。带上这个依赖后，
  // 只要 sidebarMode 被别处改回非 rail、而窄屏收起的条件仍然成立，这条
  // effect 会立刻重新收回去，不需要教 UnifiedShell 认识另一条断点线的状态。
  // biome-ignore lint/correctness/useExhaustiveDependencies: sidebarMode 只用于触发重新校验，body 内不直接引用
  useEffect(() => {
    if (!isNarrow || rightPanelCollapsed) return
    if (useUiStore.getState().userAdjustedSidebar) return
    setSidebarMode("rail")
  }, [isNarrow, rightPanelCollapsed, sidebarMode, setSidebarMode])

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

  return {
    sidebarMode,
    desktopSidebarMode,
    desktopSidebarExpandedSize,
    handleSidebarModeChange,
    handleSidebarExpandedSizeChange,
    handleRightPanelCollapsedChange,
  }
}
