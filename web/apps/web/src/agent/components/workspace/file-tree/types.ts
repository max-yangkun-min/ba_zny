import type * as sessionsApi from "../../../api/sessions"

export type FileEntry = Awaited<ReturnType<typeof sessionsApi.listDir>>[number]
export type ListDirFn = (sessionId: string, dirPath: string) => Promise<FileEntry[]>

export type EntryAction = "copy" | "delete" | "rename" | "share"

export interface TreeNodeProps {
  onOpenFile: (path: string, name: string) => Promise<void>
  onSelectPath: (path: string) => void
  onTreePathChange: (previousPath: string, nextPath?: string) => void
  openingFilePath: string | null
  selectedPath?: string
  sessionId: string
  readOnly: boolean
  onSubmitTopicAsset?: (path: string) => void
  onShareFile?: (path: string, name: string) => Promise<void>
  allowDelete: boolean
}

export interface DirectoryNodeProps extends TreeNodeProps {
  expandedDirs: Set<string>
  onToggleDir: (path: string) => void
  listDir: ListDirFn
  queryKeyScope?: readonly unknown[]
}
