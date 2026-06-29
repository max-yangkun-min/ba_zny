import { apiFetchText, type ActiveRightTab, useUiStore } from "@blade-hq/agent-kit/react"
import { WorkspaceFilesPanel as WorkspaceFilesPanelCore } from "@blade-hq/agent-kit/workspace"
import { useEditorStore } from "@/stores/editor-store"
import { openFileInPreview } from "../preview/open-file"
import { PhaseProgressPanel } from "./PhaseProgressPanel"

interface WorkspaceFilesPanelProps {
  sessionId: string | null
  enableEditor?: boolean
  className?: string
  treeContainerClassName?: string
  title?: string
  rootPath?: string
  readOnly?: boolean
  expandedDirs?: Set<string>
  onExpandedDirsChange?: (dirs: Set<string>) => void
  onShareFile?: (path: string, name: string) => Promise<void>
  onSync?: () => Promise<void>
  allowDelete?: boolean
}

export function WorkspaceFilesPanel({
  sessionId,
  enableEditor = false,
  ...props
}: WorkspaceFilesPanelProps) {
  const pushArtifact = useUiStore((s) => s.pushArtifact)

  return (
    <WorkspaceFilesPanelCore
      sessionId={sessionId}
      enableEditor={enableEditor}
      topSlot={<PhaseProgressPanel sessionId={sessionId} className="mb-0" />}
      onOpenFile={
        !sessionId
          ? undefined
          : enableEditor
            ? async (path: string) => {
                const { openFile, setFileLoading, syncFileContent } = useEditorStore.getState()
                useUiStore.getState().setActiveRightTab("text-editor" as ActiveRightTab)
                openFile(sessionId, path, "", true)
                try {
                  const content = await apiFetchText(
                    `/api/sessions/${encodeURIComponent(sessionId)}/files/${encodeURIComponent(path)}`,
                  )
                  syncFileContent(sessionId, path, content)
                } catch (error) {
                  console.error("Failed to open file:", error)
                  alert("打开文件失败")
                } finally {
                  setFileLoading(sessionId, path, false)
                }
              }
            : async (path: string, name: string) => {
                await openFileInPreview(sessionId, path, name, pushArtifact)
              }
      }
      {...props}
    />
  )
}
