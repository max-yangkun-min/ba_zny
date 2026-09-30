import { DropdownMenuItem } from "@blade-hq/ui/composites/dropdown-menu"
import { cn } from "@/lib/utils"
import { useQueryClient } from "@tanstack/react-query"
import { Copy, Download, Link2, Loader2, Pencil, Trash2, Upload } from "lucide-react"
import { toast } from "sonner"
import { getAuthedUrl } from "../../../api/client"
import * as sessionsApi from "../../../api/sessions"
import { useUiStore } from "../../../stores/ui-store"
import { FileTreeIcon } from "../../ai-elements/file-tree"
import { FileTagList } from "./FileTags"
import { getFileIcon } from "./file-icons"
import {
  getErrorMessage,
  RenameInput,
  TREE_ROW_CLASS,
  TreeRowMenu,
} from "./TreeParts"
import type { FileEntry, TreeNodeProps } from "./types"
import { useEntryActions } from "./use-entry-actions"

export function FileNode({
  entry,
  onOpenFile,
  onSelectPath,
  onTreePathChange,
  openingFilePath,
  selectedPath,
  sessionId,
  readOnly,
  onShareFile,
  onSubmitTopicAsset,
  allowDelete,
}: TreeNodeProps & { entry: FileEntry }) {
  const downloadUrl = getAuthedUrl(`/api/sessions/${sessionId}/files/${encodeURIComponent(entry.path)}`)
  const isOpening = openingFilePath === entry.path
  const isSelected = selectedPath === entry.path
  const isUnread = useUiStore((state) => state.previewUnreadArtifactKeys.includes(entry.path))
  const queryClient = useQueryClient()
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
    copyAbsolutePath,
    confirmDialog,
    share,
  } = useEntryActions({
    entry,
    sessionId,
    onTreePathChange,
    onShareFile,
    deleteErrorFallback: "删除文件失败",
    deleteConfirmTitle: `确认删除"${entry.name}"吗？`,
  })

  const handleCopy = async () => {
    setActiveAction("copy")
    try {
      await sessionsApi.copyFile(sessionId, entry.path)
      await queryClient.invalidateQueries({ queryKey: ["file-tree", sessionId] })
    } catch (error) {
      toast.error(getErrorMessage(error, "复制文件失败"))
    } finally {
      setActiveAction(null)
    }
  }

  const openEntry = () => {
    if (isRenaming) return
    onSelectPath(entry.path)
    void onOpenFile(entry.path, entry.name)
  }

  return (
    <>
      <div
        className={cn(
          TREE_ROW_CLASS,
          "items-center gap-1.5 py-1.5",
          isSelected && "bg-muted",
        )}
        draggable={!isRenaming}
        onClick={openEntry}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget || isRenaming) return
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault()
            openEntry()
          }
        }}
        onDragStart={(e) => {
          e.dataTransfer.setData("application/blade-file-ref", JSON.stringify({ path: entry.path, name: entry.name }))
          e.dataTransfer.effectAllowed = "copy"
        }}
      >
        <span className="size-2 shrink-0" />
        <FileTreeIcon>{getFileIcon(entry.name)}</FileTreeIcon>
        {isRenaming ? (
          <RenameInput
            inputRef={renameInputRef}
            value={renamingValue}
            disabled={activeAction === "rename"}
            onChange={setRenamingValue}
            onCommit={commitRename}
            onCancel={cancelRename}
          />
        ) : (
          <div className="flex min-w-0 flex-1 items-center text-left">
            <button
              type="button"
              className="min-w-0 flex-1 truncate border-0 bg-transparent p-0 text-left outline-none focus-visible:ring-1 focus-visible:ring-ring"
              onClick={(event) => {
                event.stopPropagation()
                openEntry()
              }}
              onKeyDown={(event) => {
                event.stopPropagation()
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault()
                  openEntry()
                }
              }}
            >
              {entry.name}
            </button>
            {isUnread ? (
              <span
                className="ml-1.5 h-2 w-2 shrink-0 rounded-full bg-primary group-hover:hidden"
                title="新文件"
                aria-label="新文件"
              />
            ) : null}
            <FileTagList tags={entry.tags} />
          </div>
        )}
        {isOpening ? (
          <Loader2 size={12} className="ml-auto shrink-0 animate-spin text-muted-foreground" />
        ) : null}
        <TreeRowMenu disabled={activeAction !== null || isOpening || isRenaming} label={entry.name}>
          {onSubmitTopicAsset ? <DropdownMenuItem onSelect={() => onSubmitTopicAsset(entry.path)}><Upload size={14} />提交到资产</DropdownMenuItem> : null}
          {!readOnly ? (
            <>
              <DropdownMenuItem onSelect={() => {
                const anchor = document.createElement("a")
                anchor.href = downloadUrl
                anchor.download = entry.name
                anchor.click()
              }}>
                <Download size={14} />下载文件
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => {
                onSelectPath(entry.path)
                startRename()
              }}>
                <Pencil size={14} />重命名
              </DropdownMenuItem>
            </>
          ) : null}
          <DropdownMenuItem onSelect={copyAbsolutePath}>
            <Link2 size={14} />复制绝对路径
          </DropdownMenuItem>
          {!readOnly ? (
            <>
              <DropdownMenuItem onSelect={() => void handleCopy()}>
                <Copy size={14} />在此处创建副本
              </DropdownMenuItem>
              {onShareFile ? (
                <DropdownMenuItem onSelect={share}>
                  <Link2 size={14} />共享到产物区
                </DropdownMenuItem>
              ) : null}
            </>
          ) : null}
          {!readOnly || allowDelete ? (
            <DropdownMenuItem variant="destructive" onSelect={requestDelete}>
              <Trash2 size={14} />删除文件
            </DropdownMenuItem>
          ) : null}
        </TreeRowMenu>
      </div>
      {/* 放在行外：确认框里的点击沿组件树冒泡，放进行里会触发行的打开 / 选中。 */}
      {confirmDialog}
    </>
  )
}
