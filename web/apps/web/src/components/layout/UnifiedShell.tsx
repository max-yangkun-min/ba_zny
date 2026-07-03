import type { ReactNode } from "react"
import { useCallback, useRef, useState } from "react"
import {
  type ImperativePanelHandle,
  Panel,
  PanelGroup,
  PanelResizeHandle,
} from "react-resizable-panels"
import { UnifiedHeader } from "./UnifiedHeader"
import { UnifiedSidebar } from "./UnifiedSidebar"

interface UnifiedShellProps {
  variant: "home" | "inner"
  showHeader?: boolean
  headerCenter?: ReactNode
  children: ReactNode
}

export function UnifiedShell({
  variant,
  showHeader = true,
  headerCenter,
  children,
}: UnifiedShellProps) {
  const sidebarRef = useRef<ImperativePanelHandle>(null)
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)

  const toggleSidebar = useCallback(() => {
    const panel = sidebarRef.current
    if (!panel) return
    if (panel.isCollapsed()) {
      panel.expand()
    } else {
      panel.collapse()
    }
  }, [])

  return (
    <div className="flex h-screen w-full overflow-hidden bg-[hsl(var(--background))] text-[hsl(var(--foreground))]">
      <PanelGroup direction="horizontal" autoSaveId={`unified-shell-${variant}-v1`}>
        <Panel
          id="unified-shell-sidebar"
          order={1}
          ref={sidebarRef}
          defaultSize={18}
          minSize={14}
          maxSize={34}
          collapsedSize={0}
          collapsible
          onCollapse={() => setSidebarCollapsed(true)}
          onExpand={() => setSidebarCollapsed(false)}
        >
          <UnifiedSidebar variant={variant} />
        </Panel>
        <PanelResizeHandle className="w-px cursor-col-resize bg-sidebar-border transition-colors hover:bg-[hsl(var(--ring)/0.6)]" />
        <Panel id="unified-shell-main" order={2} minSize={40}>
          <div className="flex h-full flex-col min-w-0">
            {showHeader && (
              <UnifiedHeader
                centerContent={headerCenter}
                sidebarCollapsed={sidebarCollapsed}
                onToggleSidebar={toggleSidebar}
              />
            )}
            <div className="flex-1 min-h-0">{children}</div>
          </div>
        </Panel>
      </PanelGroup>
    </div>
  )
}
