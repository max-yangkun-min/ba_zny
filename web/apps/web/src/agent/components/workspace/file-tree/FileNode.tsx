import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@blade-hq/ui/composites/dropdown-menu"
import { cn, copyToClipboard } from "@/lib/utils"
import { useQueryClient } from "@tanstack/react-query"
import { Copy, Download, Link2, Loader2, Pencil, Trash2 } from "lucide-react"
import { useState } from "react"
import { toast } from "sonner"
import { getAuthedUrl } from "../../../api/client"
import * as sessionsApi from "../../../api/sessions"
import { findCachedSession } from "../../../runtime/session-cache"
import { useUiStore } from "../../../stores/ui-store"
import { FileTreeActions, FileTreeIcon } from "../../ai-elements/file-tree"
import { FileTagList } from "./FileTags"
import { getFileIcon } from "./file-icons"
import {
  FolderPathHoverLabel,
  getErrorMessage,
  getFolderPath,
  RenameInput,
  TREE_ROW_CLASS,
  TreeActionButton,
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
  allowDelete,
}: TreeNodeProps & { entry: FileEntry }) {
  const downloadUrl = getAuthedUrl(`/api/sessions/${sessionId}/files/${encodeURIComponent(entry.path)}`)
  const isOpening = openingFilePath === entry.path
  const isSelected = selectedPath === entry.path
  const isUnread = useUiStore((state) => state.previewUnreadArtifactKeys.includes(entry.path))
  const queryClient = useQueryClient()
  const [copyMenuOpen, setCopyMenuOpen] = useState(false)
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
    deleteErrorFallback: "删除文件失败",
    deleteConfirmTitle: `确认删除"${entry.name}"吗？`,
  })

  const handleCopyPath = async () => {
    setActiveAction("copy")
    try {
      let path = entry.path
      if (!path.startsWith("/")) {
        const workspacePath =
          findCachedSession(sessionId)?.workspace_path
          ?? (await sessionsApi.getSession(sessionId)).workspace_path
        if (!workspacePath?.startsWith("/")) {
          throw new Error("无法获取文件的绝对路径")
        }
        path = `${workspacePath.replace(/\/+$/, "")}/${path.replace(/^(\.\/)+/, "")}`
      }
      if (!await copyToClipboard(path)) {
        throw new Error("复制失败，请重试")
      }
      toast.success("已复制绝对路径")
    } catch (error) {
      toast.error(getErrorMessage(error, "复制路径失败"))
    } finally {
      setActiveAction(null)
    }
  }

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

  const deleteButton = (
    <TreeActionButton
      disabled={activeAction !== null}
      onClick={requestDelete}
      title="删除文件"
    >
      {activeAction === "delete" ? <Loader2 size={12} className="animate-spin" /> : <Trash2 size={12} />}
    </TreeActionButton>
  )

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
            <FolderPathHoverLabel path={getFolderPath(entry.path)} />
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
        {!isOpening && !readOnly ? (
          <FileTreeActions className={cn("ml-auto shrink-0 group-hover:flex group-focus-within:flex", copyMenuOpen ? "flex" : "hidden")}>
            <TreeActionButton
              onClick={() => {
                const anchor = document.createElement("a")
                anchor.href = downloadUrl
                anchor.download = entry.name
                anchor.click()
              }}
              title="下载文件"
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
              {activeAction === "rename" ? (
                <Loader2 size={12} className="animate-spin" />
              ) : (
                <Pencil size={12} />
              )}
            </TreeActionButton>
            <DropdownMenu open={copyMenuOpen} onOpenChange={setCopyMenuOpen}>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  disabled={activeAction !== null}
                  onPointerDown={(event) => event.stopPropagation()}
                  onKeyDown={(event) => event.stopPropagation()}
                  onClick={(event) => event.stopPropagation()}
                  title="复制…"
                  aria-label="复制文件"
                  className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-[hsl(var(--muted-foreground))/10] hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {activeAction === "copy" ? <Loader2 size={12} className="animate-spin" /> : <Copy size={12} />}
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" onClick={(event) => event.stopPropagation()}>
                <DropdownMenuItem onSelect={() => void handleCopyPath()}>
                  <Link2 size={14} />
                  复制绝对路径
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => void handleCopy()}>
                  <Copy size={14} />
                  在此处创建副本
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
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
          </FileTreeActions>
        ) : !isOpening && allowDelete ? (
          <FileTreeActions className="ml-auto hidden shrink-0 group-hover:flex group-focus-within:flex">
            {deleteButton}
          </FileTreeActions>
        ) : null}
      </div>
      {/* 放在行外：确认框里的点击沿组件树冒泡，放进行里会触发行的打开 / 选中。 */}
      {confirmDialog}
    </>
  )
}
