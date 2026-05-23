import { useUiStore } from "@blade-hq/agent-kit/react"
import { Panel, PanelGroup, PanelResizeHandle } from "react-resizable-panels"
import { PreviewPanel } from "../../preview/PreviewPanel"
import { WorkspaceFilesPanel } from "../../workspace/WorkspaceFilesPanel"
import { MapFrame } from "./MapFrame"

const ROW_HANDLE_CLASS_NAME =
  "h-px bg-[hsl(var(--border))] transition-colors duration-150 hover:bg-[hsl(var(--ring)/0.6)] cursor-row-resize"
const COL_HANDLE_CLASS_NAME =
  "w-px bg-[hsl(var(--border))] transition-colors duration-150 hover:bg-[hsl(var(--ring)/0.6)] cursor-col-resize"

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
        <Panel defaultSize={60} minSize={28}>
          <MapFrame sessionId={sessionId} mapUrl={mapUrl} />
        </Panel>
        <PanelResizeHandle className={ROW_HANDLE_CLASS_NAME} />
        <Panel defaultSize={40} minSize={22}>
          <PanelGroup direction="horizontal" className="h-full">
            <Panel defaultSize={34} minSize={18}>
              <div className="flex h-full flex-col overflow-hidden">
                <WorkspaceFilesPanel
                  key={sessionId}
                  sessionId={sessionId}
                  title="文件夹"
                  className="min-h-0 flex-1 px-4 py-3"
                  treeContainerClassName="min-h-0 flex-1 overflow-y-auto"
                />
              </div>
            </Panel>
            <PanelResizeHandle className={COL_HANDLE_CLASS_NAME} />
            <Panel defaultSize={66} minSize={30}>
              <PreviewPanel artifacts={artifacts} activeIndex={activeArtifactIndex} />
            </Panel>
          </PanelGroup>
        </Panel>
      </PanelGroup>
    </div>
  )
}
