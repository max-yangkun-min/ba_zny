import { useRuntimeConfig } from "@/agent"
import { ResizeHandle } from "@/components/layout/ResizeHandle"
import { Panel, PanelGroup } from "react-resizable-panels"
import { CenterPanel } from "./center/CenterPanel"
import { RightPanel } from "./right/RightPanel"

export function GisShell({ sessionId }: { sessionId: string }) {
  const { data: runtimeConfig } = useRuntimeConfig()

  return (
    <PanelGroup direction="horizontal" className="h-full">
      <Panel defaultSize={67} minSize={40}>
        <CenterPanel sessionId={sessionId} mapUrl={runtimeConfig.gisMapUrl} />
      </Panel>
      <ResizeHandle />
      <Panel defaultSize={33} minSize={22}>
        <RightPanel sessionId={sessionId} />
      </Panel>
    </PanelGroup>
  )
}
