import type { ReactNode } from "react"
import { useCallback, useEffect, useRef, useState } from "react"
import {
  type ImperativePanelHandle,
  Panel,
  PanelGroup,
} from "react-resizable-panels"
import { ResizeHandle } from "./ResizeHandle"
import { PanelLeft } from "lucide-react"
import { useMediaQuery } from "@/hooks/use-media-query"
import { UnifiedHeader } from "./UnifiedHeader"
import { UnifiedSidebar } from "./UnifiedSidebar"

interface UnifiedShellProps {
  variant: "home" | "inner"
  showHeader?: boolean
  headerCenter?: ReactNode
  sidebarMode?: SidebarMode
  onSidebarModeChange?: (mode: SidebarMode, source: "user" | "system") => void
  onRightPanelCollapsedChange?: (collapsed: boolean, source: "user" | "system") => void
  children: ReactNode
}

export type SidebarMode = "expanded" | "rail"

export function UnifiedShell({
  variant,
  showHeader = true,
  headerCenter,
  sidebarMode: controlledSidebarMode,
  onSidebarModeChange,
  onRightPanelCollapsedChange,
  children,
}: UnifiedShellProps) {
  const sidebarRef = useRef<ImperativePanelHandle>(null)
  const [internalSidebarMode, setInternalSidebarMode] = useState<SidebarMode>("expanded")
  const sidebarMode = controlledSidebarMode ?? internalSidebarMode
  const sidebarCollapsed = sidebarMode === "rail"
  const isCompactScreen = useMediaQuery("(max-width: 767px)")
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth)
  const collapsedSidebarSize = isCompactScreen ? 4 : (68 / viewportWidth) * 100
  const wasCompactScreenRef = useRef(false)
  const desktopSidebarWasCollapsedRef = useRef(false)
  // 拖拽把手调整宽度时关掉过渡，否则拖拽会有拖影延迟；折叠/展开（点按钮、代码驱动）
  // 才需要平滑过渡。
  const [isSidebarResizing, setIsSidebarResizing] = useState(false)
  // 程序化 collapse/expand（模式同步、窄屏适配）期间置位，
  // 让 onCollapse/onExpand 能区分"用户拖拽把手"与"代码驱动"。
  const isSyncingPanelRef = useRef(false)

  useEffect(() => {
    const updateViewportWidth = () => setViewportWidth(window.innerWidth)
    window.addEventListener("resize", updateViewportWidth)
    return () => window.removeEventListener("resize", updateViewportWidth)
  }, [])

  const toggleSidebar = useCallback(() => {
    const panel = sidebarRef.current
    if (!panel) return
    const nextMode: SidebarMode = panel.isCollapsed() ? "expanded" : "rail"
    isSyncingPanelRef.current = true
    if (panel.isCollapsed()) {
      panel.expand()
    } else {
      panel.collapse()
    }
    isSyncingPanelRef.current = false
    if (controlledSidebarMode === undefined) {
      setInternalSidebarMode(nextMode)
    }
    onSidebarModeChange?.(nextMode, "user")
  }, [controlledSidebarMode, onSidebarModeChange])

  useEffect(() => {
    const panel = sidebarRef.current
    if (!panel) return
    isSyncingPanelRef.current = true
    if (sidebarMode === "rail" && !panel.isCollapsed()) {
      panel.collapse()
    } else if (sidebarMode === "expanded" && panel.isCollapsed()) {
      panel.expand()
    }
    isSyncingPanelRef.current = false
  }, [sidebarMode])

  useEffect(() => {
    const panel = sidebarRef.current
    if (!panel) return
    isSyncingPanelRef.current = true
    if (isCompactScreen) {
      if (!wasCompactScreenRef.current) {
        desktopSidebarWasCollapsedRef.current = panel.isCollapsed()
      }
      panel.collapse()
      if (controlledSidebarMode === undefined) {
        setInternalSidebarMode("rail")
      }
      onSidebarModeChange?.("rail", "system")
    } else if (wasCompactScreenRef.current && !desktopSidebarWasCollapsedRef.current) {
      panel.expand()
      if (controlledSidebarMode === undefined) {
        setInternalSidebarMode("expanded")
      }
      onSidebarModeChange?.("expanded", "system")
    }
    isSyncingPanelRef.current = false
    wasCompactScreenRef.current = isCompactScreen
  }, [controlledSidebarMode, isCompactScreen, onSidebarModeChange])

  return (
    <div className="flex h-screen w-full overflow-hidden bg-[hsl(var(--background))] text-[hsl(var(--foreground))]">
      <PanelGroup direction="horizontal" autoSaveId={`unified-shell-${variant}-v1`}>
        <Panel
          id="unified-shell-sidebar"
          order={1}
          ref={sidebarRef}
          className={isSidebarResizing ? undefined : "motion-panel"}
          defaultSize={isCompactScreen ? 82 : 18}
          minSize={isCompactScreen ? 72 : 14}
          maxSize={isCompactScreen ? 90 : 34}
          collapsedSize={collapsedSidebarSize}
          collapsible
          onCollapse={() => {
            if (controlledSidebarMode === undefined) {
              setInternalSidebarMode("rail")
            }
            // 用户拖拽把手把面板收到折叠档：通知受控方，否则展开态侧栏被挤进图标栏宽度。
            if (!isSyncingPanelRef.current) {
              onSidebarModeChange?.("rail", "user")
            }
          }}
          onExpand={() => {
            if (controlledSidebarMode === undefined) {
              setInternalSidebarMode("expanded")
            }
            if (!isSyncingPanelRef.current) {
              onSidebarModeChange?.("expanded", "user")
            }
          }}
        >
          <UnifiedSidebar variant={variant} mode={sidebarMode} onToggleMode={toggleSidebar} />
        </Panel>
        <ResizeHandle onDragging={setIsSidebarResizing} />
        <Panel id="unified-shell-main" order={2} minSize={isCompactScreen ? 10 : 40}>
          <div className="flex h-full flex-col min-w-0">
            {showHeader && (
              <UnifiedHeader
                centerContent={headerCenter}
                onRightPanelCollapsedChange={onRightPanelCollapsedChange}
              />
            )}
            <div className="flex-1 min-h-0">{children}</div>
          </div>
        </Panel>
      </PanelGroup>
      {isCompactScreen && sidebarCollapsed && (
        <button
          type="button"
          className="fixed left-3 top-3 z-40 grid h-9 w-9 place-items-center rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--card))]/95 text-[hsl(var(--muted-foreground))] shadow-[var(--swf-shadow-overlay)] backdrop-blur transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
          title="展开左侧栏"
          aria-label="展开左侧栏"
          onClick={toggleSidebar}
        >
          <PanelLeft size={18} />
        </button>
      )}
    </div>
  )
}
