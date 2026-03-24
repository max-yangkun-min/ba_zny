import { cn } from "@/lib/utils"
import { sessionsApi, useChatStore, useSessionStore, useUiStore } from "@agent/core"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import {
  ChevronRight,
  File,
  FileCode2,
  FileImage,
  FileText,
  Folder,
  FolderOpen,
  Loader2,
} from "lucide-react"
import type { ReactNode } from "react"
import { useEffect, useEffectEvent, useRef, useState } from "react"
import { openFileInPreview } from "../preview/open-file"

type FileEntry = Awaited<ReturnType<typeof sessionsApi.listDir>>[number]

const ROOT_PATH = "."
const INDENT_SIZE = 16
const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "svg", "webp", "ico", "bmp"])
const CODE_EXTS = new Set([
  "ts",
  "tsx",
  "js",
  "jsx",
  "py",
  "go",
  "rs",
  "java",
  "c",
  "cpp",
  "h",
  "css",
  "json",
  "yaml",
  "yml",
  "toml",
  "sh",
  "sql",
])

interface FileTreeProps {
  sessionId: string | null
}

export function FileTree({ sessionId }: FileTreeProps) {
  const pushArtifact = useUiStore((state) => state.pushArtifact)
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(new Set([ROOT_PATH]))
  const [openingFilePath, setOpeningFilePath] = useState<string | null>(null)
  const isStreaming = useChatStore((s) => (sessionId ? (s.isStreaming[sessionId] ?? false) : false))
  const queryClient = useQueryClient()
  const prevStreamingRef = useRef(isStreaming)

  // Invalidate file tree when streaming stops (catch last-second writes)
  useEffect(() => {
    if (prevStreamingRef.current && !isStreaming && sessionId) {
      queryClient.invalidateQueries({ queryKey: ["file-tree", sessionId] })
    }
    prevStreamingRef.current = isStreaming
  }, [isStreaming, sessionId, queryClient])

  // Fetch root directory — poll every 5s while agent is streaming
  const {
    data: rootEntries,
    isLoading: rootLoading,
    error: rootError,
  } = useQuery({
    queryKey: ["file-tree", sessionId, ROOT_PATH],
    queryFn: () => sessionsApi.listDir(sessionId!, ROOT_PATH),
    enabled: !!sessionId,
    refetchInterval: isStreaming ? 5_000 : false,
  })

  const handleToggleDir = (path: string) => {
    setExpandedDirs((prev) => {
      const next = new Set(prev)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }

  const handleOpenFile = useEffectEvent(async (entry: FileEntry) => {
    if (!sessionId) return
    const currentSessionId = sessionId
    setOpeningFilePath(entry.path)
    try {
      await openFileInPreview(sessionId, entry.path, entry.name, pushArtifact, () => {
        return useSessionStore.getState().activeSessionId === currentSessionId
      })
    } finally {
      setOpeningFilePath((current) => (current === entry.path ? null : current))
    }
  })

  if (!sessionId) {
    return (
      <EmptyState
        icon={<Folder size={16} />}
        title="暂无活跃会话"
        description="选择或创建会话后查看工作区文件"
      />
    )
  }

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--background))]">
      <div className="border-b border-[hsl(var(--border))] px-3 py-2">
        <div className="text-[11px] font-medium tracking-[0.12em] text-[hsl(var(--muted-foreground))] uppercase">
          Workspace
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto py-2">
        {rootLoading ? (
          <StatusRow icon={<Loader2 size={14} className="animate-spin" />} label="加载中..." />
        ) : rootError ? (
          <EmptyState
            icon={<FileText size={16} />}
            title="文件树加载失败"
            description={rootError instanceof Error ? rootError.message : "加载失败"}
          />
        ) : !rootEntries || rootEntries.length === 0 ? (
          <EmptyState
            icon={<FolderOpen size={16} />}
            title="当前工作区为空"
            description="会话产生文件后会显示在这里"
          />
        ) : (
          <div className="flex flex-col">
            {rootEntries.map((entry) => (
              <TreeNode
                key={entry.path}
                entry={entry}
                depth={0}
                sessionId={sessionId}
                expandedDirs={expandedDirs}
                openingFilePath={openingFilePath}
                isStreaming={isStreaming}
                onToggleDir={handleToggleDir}
                onOpenFile={handleOpenFile}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

interface TreeNodeProps {
  entry: FileEntry
  depth: number
  sessionId: string
  expandedDirs: Set<string>
  openingFilePath: string | null
  isStreaming: boolean
  onToggleDir: (path: string) => void
  onOpenFile: (entry: FileEntry) => Promise<void>
}

function TreeNode({
  entry,
  depth,
  sessionId,
  expandedDirs,
  openingFilePath,
  isStreaming,
  onToggleDir,
  onOpenFile,
}: TreeNodeProps) {
  const isExpanded = expandedDirs.has(entry.path)

  if (!entry.is_dir) {
    const isOpening = openingFilePath === entry.path

    return (
      <button
        type="button"
        onClick={() => void onOpenFile(entry)}
        className="flex h-9 w-full items-center gap-2 pr-3 text-left text-sm text-[hsl(var(--foreground))] transition-colors hover:bg-[hsl(var(--accent))]"
        style={{ paddingLeft: depth * INDENT_SIZE + 12 }}
      >
        <span className="flex h-4 w-4 shrink-0 items-center justify-center text-[hsl(var(--primary))]">
          {getFileIcon(entry.name)}
        </span>
        <span className="min-w-0 flex-1 truncate">{entry.name}</span>
        {isOpening ? (
          <Loader2
            size={14}
            className="shrink-0 animate-spin text-[hsl(var(--muted-foreground))]"
          />
        ) : null}
      </button>
    )
  }

  return (
    <div>
      <button
        type="button"
        onClick={() => onToggleDir(entry.path)}
        className="flex h-9 w-full items-center gap-2 pr-3 text-left text-sm text-[hsl(var(--foreground))] transition-colors hover:bg-[hsl(var(--accent))]"
        style={{ paddingLeft: depth * INDENT_SIZE + 12 }}
        aria-expanded={isExpanded}
      >
        <span className="flex h-4 w-4 shrink-0 items-center justify-center text-[hsl(var(--muted-foreground))]">
          <ChevronRight
            size={14}
            className={cn("transition-transform", isExpanded && "rotate-90")}
          />
        </span>
        <span className="flex h-4 w-4 shrink-0 items-center justify-center text-[hsl(var(--primary))]">
          {isExpanded ? <FolderOpen size={14} /> : <Folder size={14} />}
        </span>
        <span className="min-w-0 flex-1 truncate">{entry.name}</span>
      </button>

      {isExpanded && (
        <DirChildren
          sessionId={sessionId}
          dirPath={entry.path}
          depth={depth + 1}
          expandedDirs={expandedDirs}
          openingFilePath={openingFilePath}
          isStreaming={isStreaming}
          onToggleDir={onToggleDir}
          onOpenFile={onOpenFile}
        />
      )}
    </div>
  )
}

/** Lazily fetches and renders children of an expanded directory. */
function DirChildren({
  sessionId,
  dirPath,
  depth,
  expandedDirs,
  openingFilePath,
  isStreaming,
  onToggleDir,
  onOpenFile,
}: {
  sessionId: string
  dirPath: string
  depth: number
  expandedDirs: Set<string>
  openingFilePath: string | null
  isStreaming: boolean
  onToggleDir: (path: string) => void
  onOpenFile: (entry: FileEntry) => Promise<void>
}) {
  const {
    data: entries,
    isLoading,
    error,
  } = useQuery({
    queryKey: ["file-tree", sessionId, dirPath],
    queryFn: () => sessionsApi.listDir(sessionId, dirPath),
    refetchInterval: isStreaming ? 5_000 : false,
  })

  if (isLoading) {
    return (
      <StatusRow
        icon={<Loader2 size={14} className="animate-spin" />}
        label="加载中..."
        depth={depth}
      />
    )
  }
  if (error) {
    return (
      <StatusRow
        icon={<FileText size={14} />}
        label={error instanceof Error ? error.message : "加载失败"}
        depth={depth}
      />
    )
  }
  if (!entries || entries.length === 0) {
    return <StatusRow icon={<FolderOpen size={14} />} label="空目录" depth={depth} />
  }

  return (
    <>
      {entries.map((childEntry) => (
        <TreeNode
          key={childEntry.path}
          entry={childEntry}
          depth={depth}
          sessionId={sessionId}
          expandedDirs={expandedDirs}
          openingFilePath={openingFilePath}
          isStreaming={isStreaming}
          onToggleDir={onToggleDir}
          onOpenFile={onOpenFile}
        />
      ))}
    </>
  )
}

function StatusRow({
  icon,
  label,
  depth = 0,
}: {
  icon: ReactNode
  label: string
  depth?: number
}) {
  return (
    <div
      className="flex min-h-9 items-center gap-2 pr-3 text-sm text-[hsl(var(--muted-foreground))]"
      style={{ paddingLeft: depth * INDENT_SIZE + 12 }}
    >
      <span className="flex h-4 w-4 shrink-0 items-center justify-center">{icon}</span>
      <span className="min-w-0 flex-1 break-all">{label}</span>
    </div>
  )
}

function EmptyState({
  icon,
  title,
  description,
}: {
  icon: ReactNode
  title: string
  description: string
}) {
  return (
    <div className="flex h-full min-h-[12rem] flex-col items-center justify-center gap-3 px-6 text-center">
      <div className="flex h-10 w-10 items-center justify-center rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--muted))] text-[hsl(var(--muted-foreground))]">
        {icon}
      </div>
      <div className="space-y-1">
        <div className="text-sm font-medium text-[hsl(var(--foreground))]">{title}</div>
        <div className="text-sm text-[hsl(var(--muted-foreground))]">{description}</div>
      </div>
    </div>
  )
}

function getFileIcon(fileName: string) {
  const ext = fileName.split(".").pop()?.toLowerCase() ?? ""
  if (IMAGE_EXTS.has(ext)) return <FileImage size={14} />
  if (CODE_EXTS.has(ext)) return <FileCode2 size={14} />
  if (ext === "md" || ext === "markdown") return <FileText size={14} />
  return <File size={14} />
}
