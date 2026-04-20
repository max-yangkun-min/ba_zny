import { Panel, PanelGroup, PanelResizeHandle } from "react-resizable-panels"
import { WorkspaceFilesPanel } from "../../workspace/WorkspaceFilesPanel"
import { GoalsPanel } from "./GoalsPanel"
import { ResourcesPanel } from "./ResourcesPanel"
import { TargetsPanel } from "./TargetsPanel"

const RESIZE_HANDLE_CLASS_NAME =
  "h-px bg-[hsl(var(--border))] transition-colors duration-150 hover:bg-[hsl(var(--ring)/0.6)] cursor-row-resize"

export function LeftPanel({
  sessionId,
  loading = false,
}: {
  sessionId: string
  loading?: boolean
}) {
  return (
    <div className="h-full bg-[hsl(var(--background))]">
      <PanelGroup direction="vertical" className="h-full">
        <Panel defaultSize={25} minSize={15}>
          <GoalsPanel sessionId={sessionId} loading={loading} />
        </Panel>
        <PanelResizeHandle className={RESIZE_HANDLE_CLASS_NAME} />
        <Panel defaultSize={24} minSize={15}>
          <ResourcesPanel sessionId={sessionId} loading={loading} />
        </Panel>
        <PanelResizeHandle className={RESIZE_HANDLE_CLASS_NAME} />
        <Panel defaultSize={24} minSize={15}>
          <TargetsPanel sessionId={sessionId} loading={loading} />
        </Panel>
        <PanelResizeHandle className={RESIZE_HANDLE_CLASS_NAME} />
        <Panel defaultSize={27} minSize={16}>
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
      </PanelGroup>
    </div>
  )
}
