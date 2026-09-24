import { useRuntimeConfig } from "@/agent"
import { PanelSeparator } from "@/components/layout/ResizeHandle"
import { ResizablePanel, ResizablePanelGroup } from "@blade-hq/ui/composites/resizable"
import { CenterPanel } from "./center/CenterPanel"
import { RightPanel } from "./right/RightPanel"

export function GisShell({ sessionId }: { sessionId: string }) {
  const { data: runtimeConfig } = useRuntimeConfig()

  return (
    <ResizablePanelGroup orientation="horizontal" className="h-full">
      <ResizablePanel style={{ overflow: "hidden" }} defaultSize="67%" minSize="40%">
        <CenterPanel sessionId={sessionId} mapUrl={runtimeConfig.gisMapUrl} />
      </ResizablePanel>
      <PanelSeparator disableDoubleClick />
      <ResizablePanel style={{ overflow: "hidden" }} defaultSize="33%" minSize="22%">
        <RightPanel sessionId={sessionId} />
      </ResizablePanel>
    </ResizablePanelGroup>
  )
}
