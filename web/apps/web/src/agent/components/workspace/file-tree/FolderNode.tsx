import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@blade-hq/ui/components/collapsible"
import { cn } from "@/lib/utils"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { ChevronRight, Copy, Download, Link2, Loader2, Pencil, Trash2 } from "lucide-react"
import { toast } from "sonner"
import * as sessionsApi from "../../../api/sessions"
import { FileTreeActions, FileTreeIcon, FileTreeName } from "../../ai-elements/file-tree"
import { FileNode } from "./FileNode"
import { FileTagList } from "./FileTags"
import { getFolderIcon } from "./file-icons"
import {
  FolderPathHoverLabel,
  getErrorMessage,
  getFolderPath,
  RenameInput,
  TREE_ROW_CLASS,
  TreeActionButton,
} from "./TreeParts"
import type { DirectoryNodeProps, FileEntry } from "./types"
import { useEntryActions } from "./use-entry-actions"

export function FolderNode({
  entry,
  expandedDirs,
  openingFilePath,
  onOpenFile,
  onSelectPath,
  onToggleDir,
  onTreePathChange,
  selectedPath,
  sessionId,
  readOnly,
  onShareFile,
  allowDelete,
  listDir,
  queryKeyScope,
}: DirectoryNodeProps & { entry: FileEntry }) {
  const queryClient = useQueryClient()
  const isExpanded = expandedDirs.has(entry.path)
  const isSelected = selectedPath === entry.path
  const isCurrentSessionDir = entry.name === sessionId
  const {
    activeAction,
    setActiveAction,
    renameInputRef,
    isRenaming,
    renamingValue,
    setRenamingValue,
    startRename,
    commitRename,
    cancelRename,
    requestDelete,
    confirmDialog,
    share,
  } = useEntryActions({
    entry,
    sessionId,
    onTreePathChange,
    onShareFile,
    deleteErrorFallback: "删除目录失败",
    deleteConfirmTitle: `确认删除目录"${entry.name}"吗？`,
  })

  const downloadUrl = sessionsApi.getDownloadDirUrl(sessionId, entry.path)

  const handleCopy = async () => {
    setActiveAction("copy")
    try {
      await sessionsApi.copyFile(sessionId, entry.path)
      await queryClient.invalidateQueries({ queryKey: ["file-tree", sessionId] })
    } catch (error) {
      toast.error(getErrorMessage(error, "复制目录失败"))
    } finally {
      setActiveAction(null)
    }
  }

  const deleteButton = (
    <TreeActionButton
      disabled={activeAction !== null}
      onClick={requestDelete}
      title="删除目录"
    >
      {activeAction === "delete" ? <Loader2 size={12} className="animate-spin" /> : <Trash2 size={12} />}
    </TreeActionButton>
  )

  return (
    <Collapsible open={isExpanded} onOpenChange={() => onToggleDir(entry.path)}>
      <div>
        <div
          className={cn(TREE_ROW_CLASS, isSelected && "bg-muted")}
          draggable={!isRenaming}
          onDragStart={(e) => {
            e.dataTransfer.setData("application/blade-file-ref", JSON.stringify({ path: entry.path, name: entry.name }))
            e.dataTransfer.effectAllowed = "copy"
          }}
        >
          <CollapsibleTrigger asChild>
            <button
              type="button"
              className="flex shrink-0 cursor-pointer items-center rounded border-none bg-transparent p-0"
              title={isExpanded ? "收起目录" : "展开目录"}
            >
              <ChevronRight
                className={cn(
                  "size-5 shrink-0 text-muted-foreground transition-transform",
                  isExpanded && "rotate-90",
                )}
              />
            </button>
          </CollapsibleTrigger>
          {isRenaming ? (
            <>
              <FileTreeIcon>{getFolderIcon()}</FileTreeIcon>
              <RenameInput
                inputRef={renameInputRef}
                value={renamingValue}
                disabled={activeAction === "rename"}
                onChange={setRenamingValue}
                onCommit={commitRename}
                onCancel={cancelRename}
              />
            </>
          ) : (
            <button
              type="button"
              className="flex min-w-0 flex-1 cursor-pointer items-center gap-1 border-none bg-transparent p-0 text-left"
              onClick={() => {
                onToggleDir(entry.path)
                onSelectPath(entry.path)
              }}
            >
              <FileTreeIcon>{getFolderIcon()}</FileTreeIcon>
              <FileTreeName className="min-w-0 flex-1">{entry.name}</FileTreeName>
              <FolderPathHoverLabel path={getFolderPath(entry.path)} />
              <FileTagList tags={entry.tags} />
              {isCurrentSessionDir ? (
                <span className="shrink-0 rounded-full bg-[hsl(var(--swf-success-soft))] px-2 py-[2px] text-[11px] font-medium leading-[14px] text-[hsl(var(--swf-success))]">
                  当前对话
                </span>
              ) : null}
            </button>
          )}
          {!readOnly ? <FileTreeActions className="ml-auto hidden shrink-0 group-hover:flex">
            <TreeActionButton
              onClick={() => {
                const anchor = document.createElement("a")
                anchor.href = downloadUrl
                anchor.download = `${entry.name}.zip`
                anchor.click()
              }}
              title="下载目录"
            >
              <Download size={12} />
            </TreeActionButton>
            <TreeActionButton
              disabled={activeAction !== null}
              onClick={() => {
                onSelectPath(entry.path)
                startRename()
              }}
              title="重命名"
            >
              {activeAction === "rename" ? <Loader2 size={12} className="animate-spin" /> : <Pencil size={12} />}
            </TreeActionButton>
            <TreeActionButton
              disabled={activeAction !== null}
              onClick={() => void handleCopy()}
              title="复制目录"
            >
              {activeAction === "copy" ? <Loader2 size={12} className="animate-spin" /> : <Copy size={12} />}
            </TreeActionButton>
            {onShareFile ? (
              <TreeActionButton
                disabled={activeAction !== null}
                onClick={share}
                title="共享到产物区"
              >
                {activeAction === "share" ? <Loader2 size={12} className="animate-spin" /> : <Link2 size={12} />}
              </TreeActionButton>
            ) : null}
            {deleteButton}
          </FileTreeActions> : allowDelete ? (
            <FileTreeActions className="ml-auto hidden shrink-0 group-hover:flex">
              {deleteButton}
            </FileTreeActions>
          ) : null}
        </div>
        <CollapsibleContent className="overflow-hidden data-[state=closed]:animate-collapsible-up data-[state=open]:animate-collapsible-down">
          <div className="ml-4 border-l pl-2">
            <LazyDirChildren
              dirPath={entry.path}
              expandedDirs={expandedDirs}
              onOpenFile={onOpenFile}
              onSelectPath={onSelectPath}
              onToggleDir={onToggleDir}
              onTreePathChange={onTreePathChange}
              openingFilePath={openingFilePath}
              selectedPath={selectedPath}
              sessionId={sessionId}
              readOnly={readOnly}
              onShareFile={onShareFile}
              allowDelete={allowDelete}
              listDir={listDir}
              queryKeyScope={queryKeyScope}
            />
          </div>
        </CollapsibleContent>
      </div>
      {/* 放在行外：确认框里的点击沿组件树冒泡，放进行里会触发行的打开 / 选中。 */}
      {confirmDialog}
    </Collapsible>
  )
}

// 与 FolderNode 互相递归，放在同一文件里避免循环引用。
function LazyDirChildren({
  dirPath,
  expandedDirs,
  onOpenFile,
  onSelectPath,
  onToggleDir,
  onTreePathChange,
  openingFilePath,
  selectedPath,
  sessionId,
  readOnly,
  onShareFile,
  allowDelete,
  listDir,
  queryKeyScope,
}: DirectoryNodeProps & { dirPath: string }) {
  const {
    data: entries,
    isLoading,
    error,
  } = useQuery({
    queryKey: ["file-tree", ...(queryKeyScope ?? [sessionId]), dirPath],
    queryFn: () => listDir(sessionId, dirPath),
  })

  if (isLoading) {
    return (
      <div className="flex items-center gap-2 px-2 py-1 text-xs text-muted-foreground">
        <Loader2 size={12} className="animate-spin" />
        <span>加载中...</span>
      </div>
    )
  }
  if (error) {
    return (
      <div className="px-2 py-1 text-xs text-muted-foreground">
        {error instanceof Error ? error.message : "加载失败"}
      </div>
    )
  }
  if (!entries || entries.length === 0) {
    return <div className="px-2 py-1 text-xs text-muted-foreground">空目录</div>
  }

  return (
    <>
      {entries.map((child) =>
        child.is_dir ? (
          <FolderNode
            key={child.path}
            entry={child}
            expandedDirs={expandedDirs}
            onOpenFile={onOpenFile}
            onSelectPath={onSelectPath}
            onToggleDir={onToggleDir}
            onTreePathChange={onTreePathChange}
            openingFilePath={openingFilePath}
            selectedPath={selectedPath}
            sessionId={sessionId}
            readOnly={readOnly}
            onShareFile={onShareFile}
            allowDelete={allowDelete}
            listDir={listDir}
            queryKeyScope={queryKeyScope}
          />
        ) : (
          <FileNode
            key={child.path}
            entry={child}
            onOpenFile={onOpenFile}
            onSelectPath={onSelectPath}
            onTreePathChange={onTreePathChange}
            openingFilePath={openingFilePath}
            selectedPath={selectedPath}
            sessionId={sessionId}
            readOnly={readOnly}
            onShareFile={onShareFile}
            allowDelete={allowDelete}
          />
        ),
      )}
    </>
  )
}
