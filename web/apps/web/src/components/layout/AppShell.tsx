import { useUiStore } from "@agent/core"
import { Panel, PanelGroup, PanelResizeHandle } from "react-resizable-panels"
import { CenterPanel } from "./CenterPanel"
import { LeftPanel } from "./LeftPanel"
import { RightPanel } from "./RightPanel"

export function AppShell() {
  const leftCollapsed = useUiStore((s) => s.leftPanelCollapsed)
  const rightCollapsed = useUiStore((s) => s.rightPanelCollapsed)

  return (
    <div className="flex h-screen bg-[hsl(var(--background))]">
      <PanelGroup direction="horizontal" className="h-full">
        <Panel
          defaultSize={20}
          minSize={15}
          collapsible
          onCollapse={() => useUiStore.getState().toggleLeftPanel()}
          onExpand={() => useUiStore.getState().toggleLeftPanel()}
        >
          <LeftPanel />
        </Panel>
        <PanelResizeHandle className="w-px bg-[hsl(var(--border))] hover:bg-[hsl(var(--ring)/0.6)] transition-colors duration-150 cursor-col-resize" />
        <Panel defaultSize={55} minSize={30}>
          <CenterPanel />
        </Panel>
        {!rightCollapsed && (
          <>
            <PanelResizeHandle className="w-px bg-[hsl(var(--border))] hover:bg-[hsl(var(--ring)/0.6)] transition-colors duration-150 cursor-col-resize" />
            <Panel defaultSize={25} minSize={15} collapsible>
              <RightPanel />
            </Panel>
          </>
        )}
      </PanelGroup>
    </div>
  )
}
