import { useConfirmDialog } from "@blade-hq/ui/composites/confirm-dialog"
import { copyToClipboard } from "@/lib/utils"
import { useQueryClient } from "@tanstack/react-query"
import { useEffect, useEffectEvent, useRef, useState } from "react"
import { toast } from "sonner"
import * as sessionsApi from "../../../api/sessions"
import { findCachedSession } from "../../../runtime/session-cache"
import { getErrorMessage } from "./TreeParts"
import type { EntryAction, FileEntry } from "./types"

/**
 * 文件与目录节点共用的菜单操作：重命名、删除（带确认）、共享到产物区、复制绝对路径。
 * 同一时刻只允许一个操作，进行中的操作记在 activeAction 里；复制等节点特有的操作也用它。
 *
 * 删除确认框（返回的 `confirmDialog`）必须渲染在行容器之外：弹层虽然挂到 Portal，React 事件
 * 仍按组件树冒泡，放在行里会让确认框里的点击触发行的打开 / 选中。
 */
export function useEntryActions({
  entry,
  sessionId,
  onTreePathChange,
  onShareFile,
  deleteErrorFallback,
  deleteConfirmTitle,
}: {
  entry: FileEntry
  sessionId: string
  onTreePathChange: (previousPath: string, nextPath?: string) => void
  onShareFile?: (path: string, name: string) => Promise<void>
  deleteErrorFallback: string
  deleteConfirmTitle: string
}) {
  const queryClient = useQueryClient()
  const renameInputRef = useRef<HTMLInputElement>(null)
  const [isRenaming, setIsRenaming] = useState(false)
  const [renamingValue, setRenamingValue] = useState(entry.name)
  const [activeAction, setActiveAction] = useState<EntryAction | null>(null)
  const { confirm, dialog: confirmDialog } = useConfirmDialog()

  useEffect(() => {
    if (!isRenaming) {
      setRenamingValue(entry.name)
    }
  }, [entry.name, isRenaming])

  useEffect(() => {
    if (!isRenaming) {
      return
    }
    renameInputRef.current?.focus()
    renameInputRef.current?.select()
  }, [isRenaming])

  const finishRename = useEffectEvent(async () => {
    const nextName = renamingValue.trim()
    if (!nextName || nextName === entry.name) {
      setIsRenaming(false)
      setRenamingValue(entry.name)
      return
    }

    setActiveAction("rename")
    try {
      const result = await sessionsApi.renameFile(sessionId, entry.path, nextName)
      onTreePathChange(entry.path, result.path)
      setIsRenaming(false)
      await queryClient.invalidateQueries({ queryKey: ["file-tree", sessionId] })
    } catch (error) {
      toast.error(getErrorMessage(error, "重命名失败"))
      renameInputRef.current?.focus()
      renameInputRef.current?.select()
    } finally {
      setActiveAction(null)
    }
  })

  const startRename = () => {
    setRenamingValue(entry.name)
    setIsRenaming(true)
  }

  const cancelRename = () => {
    setIsRenaming(false)
    setRenamingValue(entry.name)
  }

  const requestDelete = async () => {
    const confirmed = await confirm({ title: deleteConfirmTitle, confirmText: "删除", destructive: true })
    if (!confirmed) return
    setActiveAction("delete")
    try {
      await sessionsApi.deleteFile(sessionId, entry.path)
      onTreePathChange(entry.path)
      await queryClient.invalidateQueries({ queryKey: ["file-tree", sessionId] })
    } catch (error) {
      toast.error(getErrorMessage(error, deleteErrorFallback))
    } finally {
      setActiveAction(null)
    }
  }

  const copyAbsolutePath = async () => {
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

  const share = async () => {
    if (!onShareFile) return
    setActiveAction("share")
    try {
      await onShareFile(entry.path, entry.name)
      await queryClient.invalidateQueries({ queryKey: ["file-tree", sessionId] })
    } catch (error) {
      toast.error(getErrorMessage(error, "共享失败"))
    } finally {
      setActiveAction(null)
    }
  }

  return {
    activeAction,
    setActiveAction,
    renameInputRef,
    isRenaming,
    renamingValue,
    setRenamingValue,
    startRename,
    commitRename: () => void finishRename(),
    cancelRename,
    requestDelete: () => void requestDelete(),
    copyAbsolutePath: () => void copyAbsolutePath(),
    confirmDialog,
    share: () => void share(),
  }
}
