import type { ReactNode } from "react"
import { useCallback, useEffect, useRef, useState } from "react"
import {
  type ImperativePanelHandle,
  Panel,
  PanelGroup,
  PanelResizeHandle,
} from "react-resizable-panels"
import { PanelLeftClose, PanelLeftOpen } from "lucide-react"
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
  compactHeader?: boolean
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
  compactHeader = false,
  children,
}: UnifiedShellProps) {
  const sidebarRef = useRef<ImperativePanelHandle>(null)
  const [internalSidebarMode, setInternalSidebarMode] = useState<SidebarMode>("expanded")
  const sidebarMode = controlledSidebarMode ?? internalSidebarMode
  const sidebarCollapsed = sidebarMode === "rail"
  const isCompactScreen = useMediaQuery("(max-width: 767px)")
  const wasCompactScreenRef = useRef(false)
  const desktopSidebarWasCollapsedRef = useRef(false)

  const toggleSidebar = useCallback(() => {
    const panel = sidebarRef.current
    if (!panel) return
    const nextMode: SidebarMode = panel.isCollapsed() ? "expanded" : "rail"
    if (panel.isCollapsed()) {
      panel.expand()
    } else {
      panel.collapse()
    }
    if (controlledSidebarMode === undefined) {
      setInternalSidebarMode(nextMode)
    }
    onSidebarModeChange?.(nextMode, "user")
  }, [controlledSidebarMode, onSidebarModeChange])

  useEffect(() => {
    const panel = sidebarRef.current
    if (!panel) return
    if (sidebarMode === "rail" && !panel.isCollapsed()) {
      panel.collapse()
    } else if (sidebarMode === "expanded" && panel.isCollapsed()) {
      panel.expand()
    }
  }, [sidebarMode])

  useEffect(() => {
    const panel = sidebarRef.current
    if (!panel) return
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
    wasCompactScreenRef.current = isCompactScreen
  }, [controlledSidebarMode, isCompactScreen, onSidebarModeChange])

  return (
    <div className="flex h-screen w-full overflow-hidden bg-[hsl(var(--background))] text-[hsl(var(--foreground))]">
      <PanelGroup direction="horizontal" autoSaveId={`unified-shell-${variant}-v1`}>
        <Panel
          id="unified-shell-sidebar"
          order={1}
          ref={sidebarRef}
          defaultSize={isCompactScreen ? 82 : 18}
          minSize={isCompactScreen ? 72 : 14}
          maxSize={isCompactScreen ? 90 : 34}
          collapsedSize={4}
          collapsible
          onCollapse={() => {
            if (controlledSidebarMode === undefined) {
              setInternalSidebarMode("rail")
            }
          }}
          onExpand={() => {
            if (controlledSidebarMode === undefined) {
              setInternalSidebarMode("expanded")
            }
          }}
        >
          <UnifiedSidebar variant={variant} mode={sidebarMode} onToggleMode={toggleSidebar} />
        </Panel>
        <PanelResizeHandle className="w-px cursor-col-resize bg-sidebar-border transition-colors hover:bg-[hsl(var(--ring)/0.6)]" />
        <Panel id="unified-shell-main" order={2} minSize={isCompactScreen ? 10 : 40}>
          <div className="flex h-full flex-col min-w-0">
            {showHeader && (
              <UnifiedHeader
                centerContent={headerCenter}
                sidebarCollapsed={sidebarCollapsed}
                onToggleSidebar={toggleSidebar}
                onRightPanelCollapsedChange={onRightPanelCollapsedChange}
                compact={compactHeader}
              />
            )}
            <div className="flex-1 min-h-0">{children}</div>
          </div>
        </Panel>
      </PanelGroup>
      {isCompactScreen && sidebarCollapsed && (
        <button
          type="button"
          className="fixed left-3 top-3 z-40 grid h-9 w-9 place-items-center rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--card))]/95 text-[hsl(var(--muted-foreground))] shadow-lg backdrop-blur transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
          title={sidebarCollapsed ? "显示左侧栏" : "隐藏左侧栏"}
          aria-label={sidebarCollapsed ? "显示左侧栏" : "隐藏左侧栏"}
          onClick={toggleSidebar}
        >
          {sidebarCollapsed ? <PanelLeftOpen size={16} /> : <PanelLeftClose size={16} />}
        </button>
      )}
    </div>
  )
}
