import { useQueryClient } from "@tanstack/react-query"
import { Eye, EyeOff, FileText, FolderTree, FolderUp, Loader2, PanelRightOpen, RefreshCw, Upload } from "lucide-react"
import {
  type ChangeEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { listDir as listSessionDir, uploadFiles } from "../../api/sessions"
import { isUiMeta } from "../../lib/ui-meta"
import { cn } from "@/lib/utils"
import type { PreviewTarget } from "../../stores/ui-store"
import { useSessionStore } from "../../stores/session-store"
import { useChatStore } from "../../stores/chat-store"
import { useUiStore } from "../../stores/ui-store"
import { FileTree } from "./FileTree"

interface WorkspaceFileEntry {
  name: string
  path: string
  is_dir: boolean
  created_at: number
  tags?: string[]
}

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
  /** Optional slot above the file tree (e.g. phase progress in host app). */
  topSlot?: ReactNode
  /** Custom file open handler; used when enableEditor is false if provided. */
  onOpenFile?: (path: string, name: string) => Promise<void>
  listDir?: (sessionId: string, dirPath: string) => Promise<WorkspaceFileEntry[]>
  queryKeyScope?: readonly unknown[]
}

type WorkspaceTab = "files" | "resources"

interface InlineResourceItem {
  key: string
  title: string
  target: PreviewTarget
}

const EMPTY_MESSAGES: ReturnType<typeof useChatStore.getState>["messages"][string] = []

export function WorkspaceFilesPanel({
  sessionId,
  enableEditor = false,
  className,
  treeContainerClassName,
  title = "工作区",
  rootPath = ".",
  readOnly = false,
  expandedDirs: controlledExpandedDirs,
  onExpandedDirsChange,
  onShareFile,
  onSync,
  allowDelete = false,
  topSlot,
  onOpenFile,
  listDir,
  queryKeyScope,
}: WorkspaceFilesPanelProps) {
  const [internalExpandedDirs, setInternalExpandedDirs] = useState<Set<string>>(new Set([rootPath]))
  const expandedDirs = controlledExpandedDirs ?? internalExpandedDirs
  const [isUploading, setIsUploading] = useState(false)
  const [uploadProgress, setUploadProgress] = useState<number | null>(null)
  const [uploadFileCount, setUploadFileCount] = useState(0)
  const [activeTab, setActiveTab] = useState<WorkspaceTab>("files")
  const [isSyncing, setIsSyncing] = useState(false)
  const [showHidden, setShowHidden] = useState(false)
  const runtimeType = useSessionStore((state) =>
    state.sessions.find((session) => session.id === sessionId)?.runtime_type,
  )
  const canShowHidden = !listDir && runtimeType !== "daemon" && runtimeType !== "native"
  const hiddenFilesVisible = canShowHidden && showHidden
  const listFiles = useCallback(
    (id: string, path: string) => listSessionDir(id, path, hiddenFilesVisible),
    [hiddenFilesVisible],
  )
  const queryClient = useQueryClient()
  const fileInputRef = useRef<HTMLInputElement>(null)
  const folderInputRef = useRef<HTMLInputElement>(null)
  const messages = useChatStore((state) =>
    sessionId ? (state.messages[sessionId] ?? EMPTY_MESSAGES) : EMPTY_MESSAGES,
  )
  const pushArtifact = useUiStore((state) => state.pushArtifact)

  const updateExpandedDirs = useCallback(
    (dirs: Set<string>) => {
      if (!controlledExpandedDirs) {
        setInternalExpandedDirs(dirs)
      }
      onExpandedDirsChange?.(dirs)
    },
    [controlledExpandedDirs, onExpandedDirsChange],
  )

  const inlineResources = useMemo<InlineResourceItem[]>(() => {
    if (!sessionId) return []
    return messages.flatMap((message, messageIndex) =>
      (message.blocks ?? []).flatMap((block, blockIndex): InlineResourceItem[] => {
        if (block.type !== "tool_ui" || !isUiMeta(block.content) || block.content.target !== "inline") {
          return []
        }

        const ui = block.content
        const type = ui.resourceHTML ? "resource-html" : "resource-uri"
        const content = ui.resourceHTML ?? ui.resourceUri ?? ui.resourceURI ?? ""
        if (!content) return []

        const title =
          ui.title ??
          (typeof block.display_name === "string" && block.display_name.trim().length > 0
            ? block.display_name
            : "可视化产物")
        const key = `${message.entry_id ?? message.timestamp ?? messageIndex}-${block.tool_call_id ?? "ui"}-${blockIndex}`

        return [
          {
            key,
            title,
            target: {
              type,
              content,
              title,
              key,
              bridgeSessionId: sessionId,
            },
          },
        ]
      }),
    )
  }, [messages, sessionId])

  useEffect(() => {
    if (activeTab === "resources" && inlineResources.length === 0) {
      setActiveTab("files")
    }
  }, [activeTab, inlineResources.length])

  const uploadTargetDir = () => {
    const candidates = Array.from(expandedDirs)
      .filter((path) => path !== ".")
      .filter((path) => path !== rootPath)
      .filter((path) => {
        const parts = path.split("/").filter(Boolean)
        const rootParts = rootPath.split("/").filter(Boolean)
        const ancestorPrefix = path.startsWith("/") ? "/" : ""
        if (rootParts.length === 0 && path.startsWith("/")) {
          return false
        }
        if (rootParts.length > 0 && !rootParts.every((part, index) => parts[index] === part)) {
          return false
        }
        for (let index = 1; index < parts.length; index += 1) {
          const ancestor = `${ancestorPrefix}${parts.slice(0, index).join("/")}`
          if (rootParts.length > 0 && index < rootParts.length) continue
          if (!expandedDirs.has(ancestor)) return false
        }
        return true
      })

    if (candidates.length === 0) {
      return rootPath
    }

    return candidates.reduce((deepestPath, currentPath) => {
      const deepestDepth = deepestPath.split("/").filter(Boolean).length
      const currentDepth = currentPath.split("/").filter(Boolean).length
      return currentDepth > deepestDepth ? currentPath : deepestPath
    }, candidates[0] ?? ".")
  }

  const handleUploadChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const files = event.target.files
    if (!sessionId || !files || files.length === 0) {
      event.target.value = ""
      return
    }

    setIsUploading(true)
    setUploadProgress(0)
    setUploadFileCount(files.length)
    try {
      const targetDir = uploadTargetDir()
      const result = await uploadFiles(sessionId, targetDir, files, {
        onProgress: (progress) => {
          if (typeof progress.percent === "number") {
            setUploadProgress(progress.percent)
          }
        },
      })
      await queryClient.invalidateQueries({
        queryKey: ["file-tree", sessionId],
        refetchType: "all",
      })
      await queryClient.refetchQueries({
        queryKey: ["file-tree", sessionId],
        type: "active",
      })

      if (targetDir !== ".") {
        const next = new Set(expandedDirs)
        next.add(targetDir)
        updateExpandedDirs(next)
      }

      if (result.failed.length > 0) {
        alert(`部分文件上传失败: ${result.failed.join(", ")}`)
      }
    } catch (error) {
      console.error("Upload files failed", error)
      alert("上传文件失败")
    } finally {
      setIsUploading(false)
      setUploadProgress(null)
      setUploadFileCount(0)
      event.target.value = ""
    }
  }

  const handleUploadClick = () => {
    fileInputRef.current?.click()
  }

  const handleFolderUploadClick = () => {
    folderInputRef.current?.click()
  }

  return (
    <div className={cn("flex flex-col", className)}>
      {topSlot ? <div className="mb-3">{topSlot}</div> : null}
      <div className="mb-2 flex shrink-0 items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1 rounded-lg bg-[hsl(var(--muted))]/60 p-0.5 text-[11px] font-medium">
          <button
            type="button"
            onClick={() => setActiveTab("files")}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-md px-2 py-1 transition-colors",
              activeTab === "files"
                ? "bg-[hsl(var(--background))] text-[hsl(var(--foreground))] shadow-sm"
                : "text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]",
            )}
          >
            <FolderTree size={12} />
            {title}
          </button>
          {inlineResources.length > 0 ? (
            <button
              type="button"
              onClick={() => setActiveTab("resources")}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-md px-2 py-1 transition-colors",
                activeTab === "resources"
                  ? "bg-[hsl(var(--background))] text-[hsl(var(--foreground))] shadow-sm"
                  : "text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]",
              )}
            >
              <PanelRightOpen size={12} />
              可视化产物
              <span className="font-mono text-[10px] text-[hsl(var(--muted-foreground))]">
                {inlineResources.length}
              </span>
            </button>
          ) : null}
        </div>
        {canShowHidden && activeTab === "files" ? (
          <button
            type="button"
            disabled={!sessionId}
            onClick={() => setShowHidden((value) => !value)}
            aria-pressed={hiddenFilesVisible}
            aria-label={hiddenFilesVisible ? "隐藏隐藏文件" : "显示隐藏文件"}
            title={hiddenFilesVisible ? "隐藏隐藏文件" : "显示隐藏文件"}
            className={cn(
              "ml-auto rounded p-1 transition-colors hover:bg-[hsl(var(--muted-foreground))/10] disabled:opacity-50",
              hiddenFilesVisible ? "text-[hsl(var(--primary))]" : "text-[hsl(var(--muted-foreground))]",
            )}
          >
            {hiddenFilesVisible ? <Eye size={12} /> : <EyeOff size={12} />}
          </button>
        ) : null}
        {onSync ? <div className="flex items-center gap-1">
          <button
            type="button"
            disabled={!sessionId || isSyncing}
            onClick={async () => {
              setIsSyncing(true)
              try {
                await onSync()
                await queryClient.invalidateQueries({
                  queryKey: ["file-tree", sessionId],
                  refetchType: "all",
                })
              } finally {
                setIsSyncing(false)
              }
            }}
            className="rounded p-1 text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--muted-foreground))/10] hover:text-[hsl(var(--foreground))] disabled:cursor-not-allowed disabled:opacity-50"
            title="同步共享区"
          >
            {isSyncing ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />}
          </button>
        </div> : null}
        {!readOnly && activeTab === "files" ? <div className="flex items-center gap-1">
          <button
            type="button"
            disabled={!sessionId || isUploading}
            onClick={handleUploadClick}
            className="rounded p-1 text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--muted-foreground))/10] hover:text-[hsl(var(--foreground))] disabled:cursor-not-allowed disabled:opacity-50"
            title="上传文件"
          >
            {isUploading ? <Loader2 size={12} className="animate-spin" /> : <Upload size={12} />}
          </button>
          <button
            type="button"
            disabled={!sessionId || isUploading}
            onClick={handleFolderUploadClick}
            className="rounded p-1 text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--muted-foreground))/10] hover:text-[hsl(var(--foreground))] disabled:cursor-not-allowed disabled:opacity-50"
            title="上传文件夹"
          >
            {isUploading ? <Loader2 size={12} className="animate-spin" /> : <FolderUp size={12} />}
          </button>
        </div> : null}
      </div>
      {isUploading ? (
        <div className="mb-2 rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--muted))]/30 px-2 py-1.5">
          <div className="mb-1 flex items-center justify-between gap-2 text-[11px] text-[hsl(var(--muted-foreground))]">
            <span className="truncate">
              正在上传{uploadFileCount > 1 ? ` ${uploadFileCount} 个文件` : "文件"}
            </span>
            <span className="font-mono tabular-nums">
              {uploadProgress !== null ? `${Math.round(uploadProgress * 100)}%` : "上传中"}
            </span>
          </div>
          <div className="h-1 overflow-hidden rounded-full bg-[hsl(var(--muted))]">
            <div
              className="h-full rounded-full bg-[hsl(var(--primary))] transition-[width]"
              style={{ width: `${Math.round((uploadProgress ?? 0) * 100)}%` }}
            />
          </div>
        </div>
      ) : null}
      {activeTab === "resources" && inlineResources.length > 0 ? (
        <div className={cn("min-h-0 overflow-auto", treeContainerClassName)}>
          <div className="flex flex-col gap-1.5">
            {inlineResources.map((item, index) => (
              <button
                key={item.key}
                type="button"
                onClick={() => pushArtifact(item.target, "user")}
                className="group flex min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm transition-colors hover:bg-[hsl(var(--muted))]"
                title={item.title}
              >
                <FileText size={14} className="shrink-0 text-[hsl(var(--primary))]" />
                <span className="min-w-0 flex-1 truncate text-[hsl(var(--foreground))]">
                  {item.title}
                </span>
                <span className="shrink-0 font-mono text-[10px] text-[hsl(var(--muted-foreground))]">
                  {index + 1}
                </span>
              </button>
            ))}
          </div>
        </div>
      ) : (
        <div className={treeContainerClassName}>
          <FileTree
            key={sessionId ?? "workspace-empty"}
            sessionId={sessionId}
            enableEditor={enableEditor}
            expandedDirs={expandedDirs}
            onExpandedDirsChange={updateExpandedDirs}
            rootPath={rootPath}
            readOnly={readOnly}
            onShareFile={onShareFile}
            allowDelete={allowDelete}
            onOpenFile={onOpenFile}
            listDir={listDir ?? listFiles}
            queryKeyScope={canShowHidden ? [...(queryKeyScope ?? [sessionId]), hiddenFilesVisible] : queryKeyScope}
          />
        </div>
      )}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={handleUploadChange}
      />
      <input
        ref={folderInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={handleUploadChange}
        // biome-ignore lint/suspicious/noExplicitAny: webkitdirectory is a non-standard HTML attribute
        {...({ webkitdirectory: "" } as any)}
      />
    </div>
  )
}
