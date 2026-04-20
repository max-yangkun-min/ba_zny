import { useRuntimeConfig, useGisState } from "@agent/core"
import { Panel, PanelGroup, PanelResizeHandle } from "react-resizable-panels"
import { CenterPanel } from "./center/CenterPanel"
import { LeftPanel } from "./left/LeftPanel"
import { RightPanel } from "./right/RightPanel"

const RESIZE_HANDLE_CLASS_NAME =
  "w-px bg-[hsl(var(--border))] transition-colors duration-150 hover:bg-[hsl(var(--ring)/0.6)] cursor-col-resize"

export function GisShell({ sessionId }: { sessionId: string }) {
  const { loading } = useGisState(sessionId)
  const { data: runtimeConfig } = useRuntimeConfig()

  return (
    <PanelGroup direction="horizontal" className="h-full">
      <Panel defaultSize={22} minSize={16}>
        <LeftPanel sessionId={sessionId} loading={loading} />
      </Panel>
      <PanelResizeHandle className={RESIZE_HANDLE_CLASS_NAME} />
      <Panel defaultSize={45} minSize={22}>
        <CenterPanel sessionId={sessionId} mapUrl={runtimeConfig.gisMapUrl} />
      </Panel>
      <PanelResizeHandle className={RESIZE_HANDLE_CLASS_NAME} />
      <Panel defaultSize={33} minSize={22}>
        <RightPanel sessionId={sessionId} />
      </Panel>
    </PanelGroup>
  )
}
