import { useUiStore } from "@/agent"
import { PanelSeparator } from "@/components/layout/ResizeHandle"
import { ResizablePanel, ResizablePanelGroup } from "@blade-hq/ui/composites/resizable"
import { PreviewPanel } from "../../preview/PreviewPanel"
import { WorkspaceFilesPanel } from "../../workspace/WorkspaceFilesPanel"
import { MapFrame } from "./MapFrame"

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
    <div className="h-full bg-background">
      <ResizablePanelGroup orientation="vertical" className="h-full">
        <ResizablePanel style={{ overflow: "hidden" }} defaultSize="60%" minSize="28%">
          <MapFrame sessionId={sessionId} mapUrl={mapUrl} />
        </ResizablePanel>
        <PanelSeparator disableDoubleClick />
        <ResizablePanel style={{ overflow: "hidden" }} defaultSize="40%" minSize="22%">
          <ResizablePanelGroup orientation="horizontal" className="h-full">
            <ResizablePanel style={{ overflow: "hidden" }} defaultSize="34%" minSize="18%">
              <div className="flex h-full flex-col overflow-hidden">
                <WorkspaceFilesPanel
                  key={sessionId}
                  sessionId={sessionId}
                  title="文件夹"
                  className="min-h-0 flex-1 px-4 py-3"
                  treeContainerClassName="min-h-0 flex-1 overflow-y-auto"
                />
              </div>
            </ResizablePanel>
            <PanelSeparator disableDoubleClick />
            <ResizablePanel style={{ overflow: "hidden" }} defaultSize="66%" minSize="30%">
              <PreviewPanel sessionId={sessionId} artifacts={artifacts} activeIndex={activeArtifactIndex} />
            </ResizablePanel>
          </ResizablePanelGroup>
        </ResizablePanel>
      </ResizablePanelGroup>
    </div>
  )
}
