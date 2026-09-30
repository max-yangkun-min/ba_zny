import type * as sessionsApi from "../../../api/sessions"

export type FileEntry = Awaited<ReturnType<typeof sessionsApi.listDir>>[number]
export type ListDirFn = (sessionId: string, dirPath: string) => Promise<FileEntry[]>

/** 行内操作进行中的类型，同一时刻只允许一个操作。 */
export type EntryAction = "copy" | "delete" | "rename" | "share"

/** 文件与目录节点共用的参数。 */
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

/** 目录节点及其子列表额外需要的参数。 */
export interface DirectoryNodeProps extends TreeNodeProps {
  expandedDirs: Set<string>
  onToggleDir: (path: string) => void
  listDir: ListDirFn
  queryKeyScope?: readonly unknown[]
}
