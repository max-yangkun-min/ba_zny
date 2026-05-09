import {
  isUiMeta,
  type PreviewTarget,
  uploadFiles,
  useChatStore,
  useUiStore,
} from "@bladeai/agent-kit"
import { useQueryClient } from "@tanstack/react-query"
import { FolderTree, FolderUp, Loader2, RefreshCw, Upload } from "lucide-react"
import { FileText, PanelRightOpen } from "lucide-react"
import { type ChangeEvent, useEffect, useMemo, useRef, useState } from "react"
import { cn } from "@/lib/utils"
import { FileTree } from "./FileTree"
import { PhaseProgressPanel } from "./PhaseProgressPanel"

interface WorkspaceFilesPanelProps {
  sessionId: string | null
  enableEditor?: boolean
  className?: string
  treeContainerClassName?: string
  title?: string
  rootPath?: string
  readOnly?: boolean
  onShareFile?: (path: string, name: string) => Promise<void>
  onSync?: () => Promise<void>
  allowDelete?: boolean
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
  onShareFile,
  onSync,
  allowDelete = false,
}: WorkspaceFilesPanelProps) {
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(new Set())
  const [isUploading, setIsUploading] = useState(false)
  const [activeTab, setActiveTab] = useState<WorkspaceTab>("files")
  const [isSyncing, setIsSyncing] = useState(false)
  const queryClient = useQueryClient()
  const fileInputRef = useRef<HTMLInputElement>(null)
  const folderInputRef = useRef<HTMLInputElement>(null)
  const messages = useChatStore((state) =>
    sessionId ? (state.messages[sessionId] ?? EMPTY_MESSAGES) : EMPTY_MESSAGES,
  )
  const pushArtifact = useUiStore((state) => state.pushArtifact)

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
      .filter((path) => {
        const parts = path.split("/").filter(Boolean)
        for (let index = 1; index < parts.length; index += 1) {
          const ancestor = parts.slice(0, index).join("/")
          if (!expandedDirs.has(ancestor)) return false
        }
        return true
      })

    if (candidates.length === 0) {
      return "."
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
    try {
      const targetDir = uploadTargetDir()
      const result = await uploadFiles(sessionId, targetDir, files)
      await queryClient.invalidateQueries({
        queryKey: ["file-tree", sessionId],
        refetchType: "all",
      })
      await queryClient.refetchQueries({
        queryKey: ["file-tree", sessionId],
        type: "active",
      })

      if (targetDir !== ".") {
        setExpandedDirs((prev) => {
          const next = new Set(prev)
          next.add(targetDir)
          return next
        })
      }

      if (result.failed.length > 0) {
        alert(`部分文件上传失败: ${result.failed.join(", ")}`)
      }
    } catch (error) {
      console.error("Upload files failed", error)
      alert("上传文件失败")
    } finally {
      setIsUploading(false)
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
      <PhaseProgressPanel sessionId={sessionId} className="mb-3" />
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
      {activeTab === "resources" && inlineResources.length > 0 ? (
        <div className={cn("min-h-0 overflow-auto", treeContainerClassName)}>
          <div className="flex flex-col gap-1.5">
            {inlineResources.map((item, index) => (
              <button
                key={item.key}
                type="button"
                onClick={() => pushArtifact(item.target)}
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
            onExpandedDirsChange={setExpandedDirs}
            rootPath={rootPath}
            readOnly={readOnly}
            onShareFile={onShareFile}
            allowDelete={allowDelete}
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
