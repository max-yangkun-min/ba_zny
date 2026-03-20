import { Panel, PanelGroup, PanelResizeHandle } from "react-resizable-panels"
import { CenterPanel } from "./center/CenterPanel"
import { LeftPanel } from "./left/LeftPanel"
import { RightPanel } from "./right/RightPanel"

export function ShipAttackShell() {
  return (
    <PanelGroup direction="horizontal" className="h-full">
      <Panel defaultSize={30} minSize={20}>
        <LeftPanel />
      </Panel>
      <PanelResizeHandle className="w-px bg-[hsl(var(--border))] hover:bg-[hsl(var(--ring)/0.6)] transition-colors duration-150 cursor-col-resize" />
      <Panel defaultSize={40} minSize={25}>
        <CenterPanel />
      </Panel>
      <PanelResizeHandle className="w-px bg-[hsl(var(--border))] hover:bg-[hsl(var(--ring)/0.6)] transition-colors duration-150 cursor-col-resize" />
      <Panel defaultSize={30} minSize={20}>
        <RightPanel />
      </Panel>
    </PanelGroup>
  )
}
