import { useQuery, useQueryClient } from "@tanstack/react-query"
import {
  ChevronRight,
  Copy,
  Download,
  Link2,
  Loader2,
  Pencil,
  Tag,
  Trash2,
} from "lucide-react"
import {
  cloneElement,
  isValidElement,
  type ReactElement,
  type ReactNode,
} from "react"
import { useEffect, useEffectEvent, useRef, useState } from "react"
import * as sessionsApi from "../../api/sessions"
import { apiFetchText } from "../../api/client"
import { getAuthedUrl } from "../../api/client"
import { openSessionFileInPreview } from "../../lib/open-session-file"
import { cn, copyToClipboard } from "@/lib/utils"
import { toast } from "sonner"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@blade-hq/ui/composites/dropdown-menu"
import { useChatStore } from "../../stores/chat-store"
import { useSessionStore } from "../../stores/session-store"
import { useUiStore } from "../../stores/ui-store"
import { FileTree as AIFileTree, FileTreeActions, FileTreeIcon, FileTreeName } from "../ai-elements/file-tree"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@blade-hq/ui/components/collapsible"

type FileEntry = Awaited<ReturnType<typeof sessionsApi.listDir>>[number]
type ListDirFn = (sessionId: string, dirPath: string) => Promise<FileEntry[]>


const ROOT_PATH = "."
const TREE_ROW_CLASS =
  "group flex h-7 w-full items-center gap-1 overflow-hidden rounded-md px-1.5 text-left transition-colors hover:bg-muted/50"
const FOLDER_PATH_MAX_LENGTH = 36

interface FileTreeProps {
  sessionId: string | null
  checkActiveSession?: boolean
  enableEditor?: boolean
  expandedDirs?: Set<string>
  defaultExpandedDirs?: Set<string>
  onExpandedDirsChange?: (dirs: Set<string>) => void
  rootPath?: string
  readOnly?: boolean
  onShareFile?: (path: string, name: string) => Promise<void>
  allowDelete?: boolean
  onOpenFile?: (path: string, name: string) => Promise<void>
  listDir?: ListDirFn
  queryKeyScope?: readonly unknown[]
}

export function FileTree({
  sessionId,
  checkActiveSession = true,
  enableEditor = false,
  expandedDirs: controlledExpandedDirs,
  defaultExpandedDirs,
  onExpandedDirsChange,
  rootPath = ROOT_PATH,
  readOnly = false,
  onShareFile,
  allowDelete = false,
  onOpenFile,
  listDir = (sessionId, dirPath) => sessionsApi.listDir(sessionId, dirPath),
  queryKeyScope,
}: FileTreeProps) {
  const pushArtifact = useUiStore((state) => state.pushArtifact)
  const [internalExpandedDirs, setInternalExpandedDirs] = useState<Set<string>>(
    () => new Set(defaultExpandedDirs ?? [rootPath]),
  )
  const expandedDirs = controlledExpandedDirs ?? internalExpandedDirs
  const [selectedPath, setSelectedPath] = useState<string | undefined>()
  const [openingFilePath, setOpeningFilePath] = useState<string | null>(null)
  const isStreaming = useChatStore((s) => (sessionId ? (s.isStreaming[sessionId] ?? false) : false))
  const queryClient = useQueryClient()
  const prevStreamingRef = useRef(isStreaming)

  const applyExpandedDirs = useEffectEvent((dirs: Set<string>) => {
    if (!controlledExpandedDirs) {
      setInternalExpandedDirs(dirs)
    }
    onExpandedDirsChange?.(dirs)
  })

  useEffect(() => {
    if (prevStreamingRef.current && !isStreaming && sessionId) {
      queryClient.invalidateQueries({ queryKey: ["file-tree", sessionId] })
    }
    prevStreamingRef.current = isStreaming
  }, [isStreaming, sessionId, queryClient])

  const onExpandedDirsChangeStable = useEffectEvent((dirs: Set<string>) => {
    onExpandedDirsChange?.(dirs)
  })

  // biome-ignore lint/correctness/useExhaustiveDependencies: mount-only effect, intentionally empty deps
  useEffect(() => {
    onExpandedDirsChangeStable(expandedDirs)
  }, [])

  const handleExpandedChange = (dirs: Set<string>) => {
    applyExpandedDirs(dirs)
  }

  const toggleExpandedDir = (path: string) => {
    const next = new Set(expandedDirs)
    if (next.has(path)) {
      next.delete(path)
    } else {
      next.add(path)
    }
    handleExpandedChange(next)
  }

  const handleTreePathChange = useEffectEvent((previousPath: string, nextPath?: string) => {
    setSelectedPath((current) => {
      if (!current) {
        return current
      }
      if (current === previousPath || current.startsWith(`${previousPath}/`)) {
        if (!nextPath) {
          return undefined
        }
        return current === previousPath
          ? nextPath
          : `${nextPath}${current.slice(previousPath.length)}`
      }
      return current
    })

    const nextExpanded = new Set<string>()
    for (const path of expandedDirs) {
      if (path === previousPath || path.startsWith(`${previousPath}/`)) {
        if (nextPath) {
          nextExpanded.add(
            path === previousPath ? nextPath : `${nextPath}${path.slice(previousPath.length)}`,
          )
        }
        continue
      }
      nextExpanded.add(path)
    }
    handleExpandedChange(nextExpanded)
  })

  const {
    data: rootEntries,
    isLoading: rootLoading,
    error: rootError,
  } = useQuery({
    queryKey: ["file-tree", ...(queryKeyScope ?? [sessionId]), rootPath],
    queryFn: () => listDir(sessionId!, rootPath),
    enabled: !!sessionId,
    refetchInterval: isStreaming ? 60_000 : false,
  })

  const handleOpenFile = useEffectEvent(async (path: string, name: string) => {
    if (!sessionId) return
    const currentSessionId = sessionId
    setOpeningFilePath(path)
    setSelectedPath(path)
    try {
      if (onOpenFile) {
        await onOpenFile(path, name)
      } else if (enableEditor) {
        const content = await apiFetchText(
          `/api/sessions/${encodeURIComponent(sessionId)}/files/${encodeURIComponent(path)}`,
        )
        void content
        alert("enableEditor 需在宿主应用中提供 onOpenFile")
      } else {
        await openSessionFileInPreview(sessionId, path, name, pushArtifact, () => {
          return checkActiveSession ? useSessionStore.getState().activeSessionId === currentSessionId : true
        })
      }
    } finally {
      setOpeningFilePath((current) => (current === path ? null : current))
    }
  })

  const handleSelect = (path: string) => {
    setSelectedPath(path)
  }

  if (!sessionId) {
    return <EmptyState title="暂无活跃会话" description="选择或创建会话后查看工作区文件" />
  }

  if (rootLoading) {
    return (
      <div className="flex items-center gap-1.5 px-2 py-2 text-[11px] text-[hsl(var(--muted-foreground))]">
        <Loader2 size={12} className="animate-spin" />
        <span>加载中...</span>
      </div>
    )
  }

  if (rootError) {
    return (
      <EmptyState
        title="文件树加载失败"
        description={rootError instanceof Error ? rootError.message : "加载失败"}
      />
    )
  }

  if (!rootEntries || rootEntries.length === 0) {
    return <EmptyState title="当前工作区为空" description="会话产生文件后会显示在这里" />
  }

  return (
    <AIFileTree
      expanded={expandedDirs}
      onExpandedChange={handleExpandedChange}
      selectedPath={selectedPath}
      onSelect={handleSelect}
      className="border-none bg-transparent text-[12px]"
    >
      {rootEntries.map((entry) =>
        entry.is_dir ? (
          <FolderNode
            key={entry.path}
            entry={entry}
            expandedDirs={expandedDirs}
            isStreaming={isStreaming}
            onOpenFile={handleOpenFile}
            onSelectPath={handleSelect}
            onToggleDir={toggleExpandedDir}
            onTreePathChange={handleTreePathChange}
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
            key={entry.path}
            entry={entry}
            onOpenFile={handleOpenFile}
            onSelectPath={handleSelect}
            onTreePathChange={handleTreePathChange}
            openingFilePath={openingFilePath}
            selectedPath={selectedPath}
            sessionId={sessionId}
            readOnly={readOnly}
            onShareFile={onShareFile}
            allowDelete={allowDelete}
          />
        ),
      )}
    </AIFileTree>
  )
}

function FolderNode({
  entry,
  expandedDirs,
  isStreaming,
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
}: {
  entry: FileEntry
  expandedDirs: Set<string>
  isStreaming: boolean
  openingFilePath: string | null
  onOpenFile: (path: string, name: string) => Promise<void>
  onSelectPath: (path: string) => void
  onToggleDir: (path: string) => void
  onTreePathChange: (previousPath: string, nextPath?: string) => void
  selectedPath?: string
  sessionId: string
  readOnly: boolean
  onShareFile?: (path: string, name: string) => Promise<void>
  allowDelete: boolean
  listDir: ListDirFn
  queryKeyScope?: readonly unknown[]
}) {
  const queryClient = useQueryClient()
  const isExpanded = expandedDirs.has(entry.path)
  const isSelected = selectedPath === entry.path
  const isCurrentSessionDir = entry.name === sessionId
  const renameInputRef = useRef<HTMLInputElement>(null)
  const [isRenaming, setIsRenaming] = useState(false)
  const [renamingValue, setRenamingValue] = useState(entry.name)
  const [activeAction, setActiveAction] = useState<"copy" | "delete" | "rename" | "share" | null>(null)

  const downloadUrl = sessionsApi.getDownloadDirUrl(sessionId, entry.path)

  useEffect(() => {
    if (!isRenaming) setRenamingValue(entry.name)
  }, [entry.name, isRenaming])

  useEffect(() => {
    if (!isRenaming) return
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
      alert(getErrorMessage(error, "重命名失败"))
      renameInputRef.current?.focus()
      renameInputRef.current?.select()
    } finally {
      setActiveAction(null)
    }
  })

  const cancelRename = () => {
    setIsRenaming(false)
    setRenamingValue(entry.name)
  }

  const handleCopy = async () => {
    setActiveAction("copy")
    try {
      await sessionsApi.copyFile(sessionId, entry.path)
      await queryClient.invalidateQueries({ queryKey: ["file-tree", sessionId] })
    } catch (error) {
      alert(getErrorMessage(error, "复制目录失败"))
    } finally {
      setActiveAction(null)
    }
  }

  const handleDelete = async () => {
    if (!window.confirm(`确认删除目录"${entry.name}"吗？`)) {
      return
    }
    setActiveAction("delete")
    try {
      await sessionsApi.deleteFile(sessionId, entry.path)
      onTreePathChange(entry.path)
      await queryClient.invalidateQueries({ queryKey: ["file-tree", sessionId] })
    } catch (error) {
      alert(getErrorMessage(error, "删除目录失败"))
    } finally {
      setActiveAction(null)
    }
  }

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
                  "size-5 shrink-0 text-[hsl(var(--muted-foreground))] transition-transform",
                  isExpanded && "rotate-90",
                )}
              />
            </button>
          </CollapsibleTrigger>
          {isRenaming ? (
            <>
              <FileTreeIcon>{getFolderIcon()}</FileTreeIcon>
              <input
                ref={renameInputRef}
                value={renamingValue}
                className="h-6 min-w-0 flex-1 rounded border border-[hsl(var(--border))] bg-background px-2 text-xs outline-none ring-offset-background focus-visible:ring-1 focus-visible:ring-[hsl(var(--ring))]"
                disabled={activeAction === "rename"}
                onBlur={() => void finishRename()}
                onChange={(event) => setRenamingValue(event.target.value)}
                onClick={(event) => event.stopPropagation()}
                onKeyDown={(event) => {
                  event.stopPropagation()
                  if (event.key === "Enter") {
                    event.preventDefault()
                    void finishRename()
                  } else if (event.key === "Escape") {
                    event.preventDefault()
                    cancelRename()
                  }
                }}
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
                setRenamingValue(entry.name)
                setIsRenaming(true)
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
                onClick={async () => {
                  setActiveAction("share")
                  try {
                    await onShareFile(entry.path, entry.name)
                    await queryClient.invalidateQueries({ queryKey: ["file-tree", sessionId] })
                  } catch (error) {
                    alert(getErrorMessage(error, "共享失败"))
                  } finally {
                    setActiveAction(null)
                  }
                }}
                title="共享到产物区"
              >
                {activeAction === "share" ? <Loader2 size={12} className="animate-spin" /> : <Link2 size={12} />}
              </TreeActionButton>
            ) : null}
            <TreeActionButton
              disabled={activeAction !== null}
              onClick={() => void handleDelete()}
              title="删除目录"
            >
              {activeAction === "delete" ? <Loader2 size={12} className="animate-spin" /> : <Trash2 size={12} />}
            </TreeActionButton>
          </FileTreeActions> : allowDelete ? (
            <FileTreeActions className="ml-auto hidden shrink-0 group-hover:flex">
              <TreeActionButton
                disabled={activeAction !== null}
                onClick={() => void handleDelete()}
                title="删除目录"
              >
                {activeAction === "delete" ? <Loader2 size={12} className="animate-spin" /> : <Trash2 size={12} />}
              </TreeActionButton>
            </FileTreeActions>
          ) : null}
        </div>
        <CollapsibleContent className="overflow-hidden data-[state=closed]:animate-collapsible-up data-[state=open]:animate-collapsible-down">
          <div className="ml-4 border-l pl-2">
            <LazyDirChildren
              dirPath={entry.path}
              expandedDirs={expandedDirs}
              isStreaming={isStreaming}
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
    </Collapsible>
  )
}

function FileNode({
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
}: {
  entry: FileEntry
  onOpenFile: (path: string, name: string) => Promise<void>
  onSelectPath: (path: string) => void
  onTreePathChange: (previousPath: string, nextPath?: string) => void
  openingFilePath: string | null
  selectedPath?: string
  sessionId: string
  readOnly: boolean
  onShareFile?: (path: string, name: string) => Promise<void>
  allowDelete: boolean
}) {
  const downloadUrl = getAuthedUrl(`/api/sessions/${sessionId}/files/${encodeURIComponent(entry.path)}`)
  const isOpening = openingFilePath === entry.path
  const isSelected = selectedPath === entry.path
  const isUnread = useUiStore((state) => state.previewUnreadArtifactKeys.includes(entry.path))
  const queryClient = useQueryClient()
  const renameInputRef = useRef<HTMLInputElement>(null)
  const [isRenaming, setIsRenaming] = useState(false)
  const [copyMenuOpen, setCopyMenuOpen] = useState(false)
  const [renamingValue, setRenamingValue] = useState(entry.name)
  const [activeAction, setActiveAction] = useState<"copy" | "delete" | "rename" | "share" | null>(null)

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
      alert(getErrorMessage(error, "重命名失败"))
      renameInputRef.current?.focus()
      renameInputRef.current?.select()
    } finally {
      setActiveAction(null)
    }
  })

  const cancelRename = () => {
    setIsRenaming(false)
    setRenamingValue(entry.name)
  }

  const handleCopyPath = async () => {
    setActiveAction("copy")
    try {
      let path = entry.path
      if (!path.startsWith("/")) {
        const workspacePath =
          useSessionStore.getState().sessions.find((session) => session.id === sessionId)?.workspace_path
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
      alert(getErrorMessage(error, "复制路径失败"))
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
      alert(getErrorMessage(error, "复制文件失败"))
    } finally {
      setActiveAction(null)
    }
  }

  const handleDelete = async () => {
    if (!window.confirm(`确认删除"${entry.name}"吗？`)) {
      return
    }
    setActiveAction("delete")
    try {
      await sessionsApi.deleteFile(sessionId, entry.path)
      onTreePathChange(entry.path)
      await queryClient.invalidateQueries({ queryKey: ["file-tree", sessionId] })
    } catch (error) {
      alert(getErrorMessage(error, "删除文件失败"))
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
        <input
          ref={renameInputRef}
          value={renamingValue}
          className="h-6 min-w-0 flex-1 rounded border border-[hsl(var(--border))] bg-background px-2 text-xs outline-none ring-offset-background focus-visible:ring-1 focus-visible:ring-[hsl(var(--ring))]"
          disabled={activeAction === "rename"}
          onBlur={() => void finishRename()}
          onChange={(event) => setRenamingValue(event.target.value)}
          onClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => {
            event.stopPropagation()
            if (event.key === "Enter") {
              event.preventDefault()
              void finishRename()
            } else if (event.key === "Escape") {
              event.preventDefault()
              cancelRename()
            }
          }}
        />
      ) : (
        <div className="flex min-w-0 flex-1 items-center text-left">
          <button
            type="button"
            className="min-w-0 flex-1 truncate border-0 bg-transparent p-0 text-left outline-none focus-visible:ring-1 focus-visible:ring-[hsl(var(--ring))]"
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
              className="ml-1.5 h-2 w-2 shrink-0 rounded-full bg-[hsl(var(--primary))] group-hover:hidden"
              title="新文件"
              aria-label="新文件"
            />
          ) : null}
          <FileTagList tags={entry.tags} />
        </div>
      )}
      {isOpening ? (
        <Loader2 size={12} className="ml-auto shrink-0 animate-spin text-[hsl(var(--muted-foreground))]" />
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
              setRenamingValue(entry.name)
              setIsRenaming(true)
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
                className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--muted-foreground))/10] hover:text-[hsl(var(--foreground))] disabled:cursor-not-allowed disabled:opacity-50"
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
              onClick={async () => {
                setActiveAction("share")
                try {
                  await onShareFile(entry.path, entry.name)
                  await queryClient.invalidateQueries({ queryKey: ["file-tree", sessionId] })
                } catch (error) {
                  alert(getErrorMessage(error, "共享失败"))
                } finally {
                  setActiveAction(null)
                }
              }}
              title="共享到产物区"
            >
              {activeAction === "share" ? <Loader2 size={12} className="animate-spin" /> : <Link2 size={12} />}
            </TreeActionButton>
          ) : null}
          <TreeActionButton
            disabled={activeAction !== null}
            onClick={() => void handleDelete()}
            title="删除文件"
          >
            {activeAction === "delete" ? (
              <Loader2 size={12} className="animate-spin" />
            ) : (
              <Trash2 size={12} />
            )}
          </TreeActionButton>
        </FileTreeActions>
      ) : !isOpening && allowDelete ? (
        <FileTreeActions className="ml-auto hidden shrink-0 group-hover:flex group-focus-within:flex">
          <TreeActionButton
            disabled={activeAction !== null}
            onClick={() => void handleDelete()}
            title="删除文件"
          >
            {activeAction === "delete" ? <Loader2 size={12} className="animate-spin" /> : <Trash2 size={12} />}
          </TreeActionButton>
        </FileTreeActions>
      ) : null}
      </div>
  )
}

function LazyDirChildren({
  dirPath,
  expandedDirs,
  isStreaming,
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
}: {
  dirPath: string
  expandedDirs: Set<string>
  isStreaming: boolean
  onOpenFile: (path: string, name: string) => Promise<void>
  onSelectPath: (path: string) => void
  onToggleDir: (path: string) => void
  onTreePathChange: (previousPath: string, nextPath?: string) => void
  openingFilePath: string | null
  selectedPath?: string
  sessionId: string
  readOnly: boolean
  onShareFile?: (path: string, name: string) => Promise<void>
  allowDelete: boolean
  listDir: ListDirFn
  queryKeyScope?: readonly unknown[]
}) {
  const {
    data: entries,
    isLoading,
    error,
  } = useQuery({
    queryKey: ["file-tree", ...(queryKeyScope ?? [sessionId]), dirPath],
    queryFn: () => listDir(sessionId, dirPath),
    refetchInterval: isStreaming ? 60_000 : false,
  })

  if (isLoading) {
    return (
      <div className="flex items-center gap-2 px-2 py-1 text-xs text-[hsl(var(--muted-foreground))]">
        <Loader2 size={12} className="animate-spin" />
        <span>加载中...</span>
      </div>
    )
  }
  if (error) {
    return (
      <div className="px-2 py-1 text-xs text-[hsl(var(--muted-foreground))]">
        {error instanceof Error ? error.message : "加载失败"}
      </div>
    )
  }
  if (!entries || entries.length === 0) {
    return <div className="px-2 py-1 text-xs text-[hsl(var(--muted-foreground))]">空目录</div>
  }

  return (
    <>
      {entries.map((child) =>
        child.is_dir ? (
          <FolderNode
            key={child.path}
            entry={child}
            expandedDirs={expandedDirs}
            isStreaming={isStreaming}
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

export function FileTagTooltip({ tags, children }: { tags?: string[]; children: ReactNode }) {
  const normalizedTags = normalizeDisplayTags(tags).filter((tag) => tag !== "AI 生成")
  if (normalizedTags.length === 0) return <>{children}</>
  const label = normalizedTags.join(", ")
  if (!isValidElement(children)) return children
  const element = children as ReactElement<{ title?: string }>
  return cloneElement(element, { title: label })
}

export function FileTagList({ tags }: { tags?: string[] }) {
  const normalizedTags = normalizeDisplayTags(tags).filter((tag) => tag !== "AI 生成")
  if (normalizedTags.length === 0) return null
  const label = normalizedTags.join(", ")
  return (
    <button
      type="button"
      className="ml-1 inline-flex size-4 shrink-0 items-center justify-center rounded-sm border-0 bg-transparent p-0 text-[hsl(var(--muted-foreground))] outline-none focus-visible:ring-1 focus-visible:ring-[hsl(var(--ring))]"
      title={label}
      aria-label={`文件标签：${label}`}
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <Tag aria-hidden="true" size={13} strokeWidth={1.8} />
    </button>
  )
}

function normalizeDisplayTags(tags?: string[]) {
  if (!tags) return []
  return tags.flatMap((tag) => {
    const trimmed = tag.trim()
    if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) {
      return trimmed ? [trimmed] : []
    }
    try {
      const parsed = JSON.parse(trimmed)
      return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [trimmed]
    } catch {
      return [trimmed]
    }
  })
}

function getFolderPath(path: string) {
  const normalizedPath = path.replace(/\/+$/, "")
  const slashIndex = normalizedPath.lastIndexOf("/")
  if (slashIndex <= 0) {
    return slashIndex === 0 ? "/" : ""
  }
  return normalizedPath.slice(0, slashIndex)
}

function shortenFolderPath(path: string) {
  if (path.length <= FOLDER_PATH_MAX_LENGTH) {
    return path
  }
  return `...${path.slice(-FOLDER_PATH_MAX_LENGTH)}`
}

function FolderPathHoverLabel({ path }: { path: string }) {
  if (!path) return null
  return (
    <span
      className="ml-2 hidden min-w-0 max-w-[12rem] shrink truncate rounded bg-[hsl(var(--muted))] px-1.5 py-0.5 font-mono text-[10px] leading-4 text-[hsl(var(--muted-foreground))] group-hover:inline-block group-focus-within:inline-block"
      title={path}
    >
      {shortenFolderPath(path)}
    </span>
  )
}

function TreeActionButton({
  children,
  disabled = false,
  onClick,
  title,
}: {
  children: ReactNode
  disabled?: boolean
  onClick: () => void
  title: string
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onPointerDown={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation()
        onClick()
      }}
      title={title}
      className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--muted-foreground))/10] hover:text-[hsl(var(--foreground))] disabled:cursor-not-allowed disabled:opacity-50"
    >
      {children}
    </button>
  )
}

function EmptyState({ title, description }: { title: string; description: string }) {
  return (
    <div className="flex h-full min-h-[12rem] flex-col items-center justify-center gap-3 px-6 text-center">
      <div className="flex h-10 w-10 items-center justify-center text-[hsl(var(--muted-foreground))]">
        {getFolderIcon()}
      </div>
      <div className="space-y-1">
        <div className="text-sm font-medium text-[hsl(var(--foreground))]">{title}</div>
        <div className="text-sm text-[hsl(var(--muted-foreground))]">{description}</div>
      </div>
    </div>
  )
}

// ── Distinct SVG icons per file category ──

// Document (default): folded-corner page
const ICO_DOC = (
  <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z" />
    <polyline points="14 2 14 8 20 8" />
  </svg>
)

// Code: angle brackets
const ICO_CODE = (
  <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <polyline points="16 18 22 12 16 6" /><polyline points="8 6 2 12 8 18" />
  </svg>
)

// Spreadsheet / table: grid
const ICO_TABLE = (
  <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <rect x="3" y="3" width="14" height="14" rx="2" /><path d="M3 9h18" /><path d="M3 15h18" /><path d="M9 3v18" />
  </svg>
)

// Presentation: slides
const ICO_SLIDES = (
  <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <rect x="2" y="3" width="20" height="14" rx="2" /><path d="M8 21h8" /><path d="M12 17v4" />
  </svg>
)

// PDF: document with lines
const ICO_PDF = (
  <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z" />
    <path d="M8 13h8" /><path d="M8 17h5" />
  </svg>
)

// Image: landscape photo
const ICO_IMAGE = (
  <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <rect x="3" y="3" width="14" height="14" rx="2" /><circle cx="9" cy="9" r="2" /><path d="m21 15-3.09-3.09a2 2 0 0 0-2.82 0L6 21" />
  </svg>
)

// Audio: music note
const ICO_AUDIO = (
  <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M9 18V5l12-2v13" /><circle cx="6" cy="18" r="3" /><circle cx="18" cy="16" r="3" />
  </svg>
)

// Video: film/play
const ICO_VIDEO = (
  <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <rect x="2" y="2" width="20" height="20" rx="2" /><path d="m10 8 6 4-6 4V8z" />
  </svg>
)

// Archive: zip box
const ICO_ARCHIVE = (
  <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <rect x="2" y="4" width="20" height="16" rx="2" /><path d="M12 4v16" /><path d="m10 10 4 4" /><path d="m14 10-4 4" />
  </svg>
)

// Config/data: gear/settings
const ICO_CONFIG = (
  <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z" />
    <circle cx="12" cy="15" r="2" /><path d="M12 11v2" />
  </svg>
)

// Text/markdown: text lines
const ICO_TEXT = (
  <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z" />
    <path d="M8 13h8" /><path d="M8 17h8" /><path d="M8 9h3" />
  </svg>
)

// Database
const ICO_DB = (
  <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <ellipse cx="12" cy="5" rx="9" ry="3" /><path d="M3 5v14a9 3 0 0 0 18 0V5" /><path d="M3 12a9 3 0 0 0 18 0" />
  </svg>
)

// Folder
const ICO_FOLDER = (
  <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="currentColor" opacity="0.85">
    <path d="M20 6h-8l-2-2H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2z" />
  </svg>
)

// Design: pen tool
const ICO_DESIGN = (
  <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="m12 19 7-7 3 3-7 7-3-3z" /><path d="m18 13-1.5-7.5L2 2l3.5 14.5L13 18l5-5z" /><path d="m2 2 7.586 7.586" /><circle cx="11" cy="11" r="2" />
  </svg>
)

type IconEntry = { icon: ReactNode; color: string }

const EXT_ICON: Record<string, IconEntry> = {}

// Helper to register multiple extensions
function reg(exts: string[], icon: ReactNode, color: string) {
  for (const ext of exts) EXT_ICON[ext] = { icon, color }
}

// Code
reg(["py"], ICO_CODE, "text-[hsl(210,70%,58%)]")
reg(["js", "jsx"], ICO_CODE, "text-[hsl(48,90%,50%)]")
reg(["ts", "tsx"], ICO_CODE, "text-[hsl(210,80%,55%)]")
reg(["go"], ICO_CODE, "text-[hsl(195,70%,50%)]")
reg(["rs"], ICO_CODE, "text-[hsl(25,80%,55%)]")
reg(["java", "kt"], ICO_CODE, "text-[hsl(20,85%,52%)]")
reg(["rb"], ICO_CODE, "text-[hsl(0,70%,55%)]")
reg(["c", "cpp", "h", "hpp"], ICO_CODE, "text-[hsl(210,60%,55%)]")
reg(["cs"], ICO_CODE, "text-[hsl(265,55%,55%)]")
reg(["swift"], ICO_CODE, "text-[hsl(20,90%,55%)]")
reg(["html"], ICO_CODE, "text-[hsl(15,85%,55%)]")
reg(["css", "scss"], ICO_CODE, "text-[hsl(210,70%,55%)]")
reg(["vue"], ICO_CODE, "text-[hsl(153,60%,48%)]")
reg(["svelte"], ICO_CODE, "text-[hsl(15,90%,55%)]")
reg(["php"], ICO_CODE, "text-[hsl(240,40%,58%)]")
reg(["sh", "zsh"], ICO_CODE, "text-[hsl(var(--muted-foreground))]")
reg(["sql"], ICO_CODE, "text-[hsl(210,50%,55%)]")

// Config / data
reg(["json", "jsonl", "ndjson"], ICO_CONFIG, "text-[hsl(158,55%,48%)]")
reg(["yaml", "yml", "toml", "ini", "conf", "env", "lock"], ICO_CONFIG, "text-[hsl(var(--muted-foreground))]")
reg(["xml"], ICO_CODE, "text-[hsl(25,65%,52%)]")
reg(["db", "sqlite"], ICO_DB, "text-[hsl(210,50%,55%)]")
reg(["parquet"], ICO_DB, "text-[hsl(158,50%,45%)]")

// Office – brand colors
reg(["doc", "docx", "odt", "rtf", "pages"], ICO_TEXT, "text-[hsl(210,65%,52%)]")
reg(["xls", "xlsx", "csv", "tsv", "ods", "numbers"], ICO_TABLE, "text-[hsl(140,55%,42%)]")
reg(["ppt", "pptx", "odp", "key"], ICO_SLIDES, "text-[hsl(15,80%,52%)]")
reg(["pdf"], ICO_PDF, "text-[hsl(0,65%,50%)]")

// Text / markdown
reg(["md", "markdown", "txt", "log", "tex", "epub"], ICO_TEXT, "text-[hsl(var(--muted-foreground))]")

// Image
reg(["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "heic", "heif", "avif", "tif", "tiff", "svg"], ICO_IMAGE, "text-[hsl(280,55%,58%)]")
reg(["psd"], ICO_DESIGN, "text-[hsl(210,60%,55%)]")
reg(["ai"], ICO_DESIGN, "text-[hsl(25,85%,52%)]")
reg(["fig", "sketch", "xd", "blend"], ICO_DESIGN, "text-[hsl(280,50%,55%)]")

// Audio
reg(["mp3", "wav", "flac", "ogg", "aac", "aiff", "m4a", "mid"], ICO_AUDIO, "text-[hsl(330,60%,55%)]")

// Video
reg(["mp4", "mov", "mkv", "avi", "webm", "wmv", "flv", "m4v"], ICO_VIDEO, "text-[hsl(340,65%,52%)]")

// Archive
reg(["zip", "tar", "gz", "rar", "7z", "bz2", "xz", "tgz", "dmg", "iso", "pkg"], ICO_ARCHIVE, "text-[hsl(30,50%,48%)]")

// Font
reg(["ttf", "otf", "woff", "woff2"], ICO_DOC, "text-[hsl(var(--muted-foreground))]")

const DEFAULT_ICON: IconEntry = { icon: ICO_DOC, color: "text-[hsl(var(--muted-foreground))]" }
const FOLDER_COLOR = "text-[hsl(38,80%,55%)]"

function getFileIcon(fileName: string): ReactNode {
  const ext = fileName.split(".").pop()?.toLowerCase() ?? ""
  const entry = EXT_ICON[ext] ?? DEFAULT_ICON
  return <span className={`flex size-4 shrink-0 items-center justify-center ${entry.color}`}>{entry.icon}</span>
}

function getFolderIcon(): ReactNode {
  return <span className={`flex size-4 shrink-0 items-center justify-center ${FOLDER_COLOR}`}>{ICO_FOLDER}</span>
}

function getErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message) {
    return error.message
  }
  return fallback
}
