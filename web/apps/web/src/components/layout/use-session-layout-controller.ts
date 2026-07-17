import { useMediaQuery } from "@/hooks/use-media-query"
import { sessionsApi, useUiStore } from "@blade-hq/agent-kit/react"
import { useQuery } from "@tanstack/react-query"
import { useCallback, useEffect, useRef, useState } from "react"
import {
  decideSessionLayout,
  shouldHandleWorkspaceChange,
  type SessionFileState,
} from "./session-layout-policy"
import type { SidebarMode } from "./UnifiedShell"

interface WorkspaceFilesChangedDetail {
  sessionId?: string
  filePath?: string
}

interface LayoutRuntimeState {
  sessionId: string | null
  initialized: boolean
  firstFileHandled: boolean
  userAdjustedSidebar: boolean
  userAdjustedFiles: boolean
}

const INITIAL_RUNTIME_STATE: LayoutRuntimeState = {
  sessionId: null,
  initialized: false,
  firstFileHandled: false,
  userAdjustedSidebar: false,
  userAdjustedFiles: false,
}

export function useSessionLayoutController(sessionId: string | null) {
  const isNarrow = useMediaQuery("(max-width: 1359px)")
  const [sidebarMode, setSidebarMode] = useState<SidebarMode>("expanded")
  const setRightPanelCollapsed = useUiStore((state) => state.setRightPanelCollapsed)
  const setActiveRightTab = useUiStore((state) => state.setActiveRightTab)
  const setRightPanelAutoJump = useUiStore((state) => state.setRightPanelAutoJump)
  const runtimeRef = useRef<LayoutRuntimeState>(INITIAL_RUNTIME_STATE)
  const initialAutoJumpRef = useRef(true)

  const fileQuery = useQuery({
    queryKey: ["file-tree", sessionId, "."],
    queryFn: () => sessionsApi.listDir(sessionId!, "."),
    enabled: Boolean(sessionId),
  })

  const applyLayout = useCallback(
    (fileState: SessionFileState, trigger: "enter-session" | "first-file" | "viewport-change") => {
      const runtime = runtimeRef.current
      const decision = decideSessionLayout({
        viewport: isNarrow ? "narrow" : "wide",
        fileState,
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
        }
        setRightPanelCollapsed(decision.files === "collapsed")
      }
    },
    [isNarrow, setActiveRightTab, setRightPanelCollapsed],
  )

  useEffect(() => {
    const previousAutoJump = useUiStore.getState().rightPanelAutoJump
    initialAutoJumpRef.current = previousAutoJump
    runtimeRef.current = {
      ...INITIAL_RUNTIME_STATE,
      sessionId,
    }
    setSidebarMode("expanded")
    setRightPanelCollapsed(true)

    return () => {
      setRightPanelAutoJump(previousAutoJump)
    }
  }, [sessionId, setRightPanelAutoJump, setRightPanelCollapsed])

  useEffect(() => {
    if (!sessionId || runtimeRef.current.initialized || fileQuery.isLoading) return

    const fileState: SessionFileState = fileQuery.isError
      ? "error"
      : (fileQuery.data?.length ?? 0) > 0
        ? "present"
        : "empty"
    applyLayout(fileState, "enter-session")
    runtimeRef.current.initialized = true
    runtimeRef.current.firstFileHandled = fileState === "present"
  }, [applyLayout, fileQuery.data, fileQuery.isError, fileQuery.isLoading, sessionId])

  useEffect(() => {
    const runtime = runtimeRef.current
    if (!runtime.initialized) return
    const fileState: SessionFileState = (fileQuery.data?.length ?? 0) > 0 ? "present" : "empty"
    applyLayout(fileState, "viewport-change")
  }, [applyLayout, fileQuery.data])

  useEffect(() => {
    const handleWorkspaceFilesChanged = (event: Event) => {
      const detail = (event as CustomEvent<WorkspaceFilesChangedDetail>).detail
      const runtime = runtimeRef.current
      if (
        !shouldHandleWorkspaceChange({
          activeSessionId: sessionId,
          changedSessionId: detail?.sessionId ?? null,
          firstFileHandled: runtime.firstFileHandled,
        })
      ) {
        return
      }

      void fileQuery.refetch().then((result) => {
        if (runtimeRef.current.sessionId !== sessionId || runtimeRef.current.firstFileHandled) return
        if ((result.data?.length ?? 0) === 0) return
        applyLayout("present", "first-file")
        runtimeRef.current.firstFileHandled = true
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
      setRightPanelAutoJump(collapsed ? false : initialAutoJumpRef.current)
    },
    [setRightPanelAutoJump],
  )

  return {
    sidebarMode,
    handleSidebarModeChange,
    handleRightPanelCollapsedChange,
  }
}
