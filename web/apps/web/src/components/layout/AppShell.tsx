import { useUiStore } from "@agent/core"
import { useEffect, useRef } from "react"
import {
  type ImperativePanelHandle,
  Panel,
  PanelGroup,
  PanelResizeHandle,
} from "react-resizable-panels"
import { CenterPanel } from "./CenterPanel"
import { GlobalHeader } from "./GlobalHeader"
import { LeftPanel } from "./LeftPanel"
import { RightPanel } from "./RightPanel"

export function AppShell() {
  const leftCollapsed = useUiStore((s) => s.leftPanelCollapsed)
  const leftPanelSize = useUiStore((s) => s.leftPanelSize)
  const rightCollapsed = useUiStore((s) => s.rightPanelCollapsed)
  const setLeftPanelCollapsed = useUiStore((s) => s.setLeftPanelCollapsed)
  const setLeftPanelSize = useUiStore((s) => s.setLeftPanelSize)
  const leftPanelRef = useRef<ImperativePanelHandle>(null)

  useEffect(() => {
    const panel = leftPanelRef.current
    if (!panel) return

    if (leftCollapsed) {
      if (!panel.isCollapsed()) {
        panel.collapse()
      }
      return
    }

    if (panel.isCollapsed()) {
      panel.expand(leftPanelSize)
    }
  }, [leftCollapsed, leftPanelSize])

  return (
    <div className="flex h-screen flex-col bg-[hsl(var(--background))]">
      <GlobalHeader />
      <div className="min-h-0 flex-1">
        <PanelGroup direction="horizontal" className="h-full">
          <Panel
            ref={leftPanelRef}
            defaultSize={leftPanelSize}
            minSize={12}
            collapsedSize={0}
            collapsible
            onCollapse={() => setLeftPanelCollapsed(true)}
            onExpand={() => setLeftPanelCollapsed(false)}
            onResize={(size) => {
              if (size > 0) {
                setLeftPanelSize(size)
              }
            }}
          >
            <LeftPanel />
          </Panel>
          <PanelResizeHandle className="w-px bg-[hsl(var(--border))] transition-colors duration-150 hover:bg-[hsl(var(--ring)/0.6)]" />
          <Panel defaultSize={42} minSize={28}>
            <CenterPanel />
          </Panel>
          {!rightCollapsed && (
            <>
              <PanelResizeHandle className="w-px bg-[hsl(var(--border))] transition-colors duration-150 hover:bg-[hsl(var(--ring)/0.6)]" />
              <Panel defaultSize={42} minSize={24} collapsible>
                <RightPanel />
              </Panel>
            </>
          )}
        </PanelGroup>
      </div>
    </div>
  )
}
