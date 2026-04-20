import { useUiStore } from "@agent/core"
import { Panel, PanelGroup, PanelResizeHandle } from "react-resizable-panels"
import { PreviewPanel } from "../../preview/PreviewPanel"
import { MapFrame } from "./MapFrame"

const RESIZE_HANDLE_CLASS_NAME =
  "h-px bg-[hsl(var(--border))] transition-colors duration-150 hover:bg-[hsl(var(--ring)/0.6)] cursor-row-resize"

export function CenterPanel({
  sessionId,
  mapUrl,
}: {
  sessionId: string
  mapUrl: string
}) {
  const artifacts = useUiStore((state) => state.artifacts)
  const activeArtifactIndex = useUiStore((state) => state.activeArtifactIndex)

  return (
    <div className="h-full bg-[hsl(var(--background))]">
      <PanelGroup direction="vertical" className="h-full">
        <Panel defaultSize={56} minSize={28}>
          <MapFrame sessionId={sessionId} mapUrl={mapUrl} />
        </Panel>
        <PanelResizeHandle className={RESIZE_HANDLE_CLASS_NAME} />
        <Panel defaultSize={44} minSize={22}>
          <PreviewPanel artifacts={artifacts} activeIndex={activeArtifactIndex} />
        </Panel>
      </PanelGroup>
    </div>
  )
}
