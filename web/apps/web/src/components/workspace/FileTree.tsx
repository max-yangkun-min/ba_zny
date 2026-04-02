import {
  apiFetchText,
  getAuthedUrl,
  sessionsApi,
  useChatStore,
  useSessionStore,
  useUiStore,
} from "@agent/core"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import {
  FileCode2,
  FileIcon,
  FileImage,
  Download,
  FileText,
  FolderOpen,
  Loader2,
} from "lucide-react"
import type { ReactNode } from "react"
import { useEffect, useEffectEvent, useRef, useState } from "react"
import {
  FileTree as AIFileTree,
  FileTreeFile,
  FileTreeActions,
  FileTreeFolder,
  FileTreeIcon,
  FileTreeName,
} from "../ai-elements/file-tree"
import { openFileInPreview } from "../preview/open-file"
import { useEditorStore } from "@/stores/editor-store"

type FileEntry = Awaited<ReturnType<typeof sessionsApi.listDir>>[number]

const ROOT_PATH = "."
const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "svg", "webp", "ico", "bmp"])
const CODE_EXTS = new Set([
  "ts", "tsx", "js", "jsx", "py", "go", "rs", "java", "c", "cpp", "h",
  "css", "json", "yaml", "yml", "toml", "sh", "sql",
])

interface FileTreeProps {
  sessionId: string | null
  checkActiveSession?: boolean
  enableEditor?: boolean
  onExpandedDirsChange?: (dirs: Set<string>) => void
}

export function FileTree({
  sessionId,
  checkActiveSession = true,
  enableEditor = false,
  onExpandedDirsChange,
}: FileTreeProps) {
  const pushArtifact = useUiStore((state) => state.pushArtifact)
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(new Set([ROOT_PATH]))
  const [selectedPath, setSelectedPath] = useState<string | undefined>()
  const [openingFilePath, setOpeningFilePath] = useState<string | null>(null)
  const isStreaming = useChatStore((s) => (sessionId ? (s.isStreaming[sessionId] ?? false) : false))
  const queryClient = useQueryClient()
  const prevStreamingRef = useRef(isStreaming)

  useEffect(() => {
    if (prevStreamingRef.current && !isStreaming && sessionId) {
      queryClient.invalidateQueries({ queryKey: ["file-tree", sessionId] })
    }
    prevStreamingRef.current = isStreaming
  }, [isStreaming, sessionId, queryClient])

  // Sync initial expanded dirs to parent on mount (covers session-switch remount via key)
  const onExpandedDirsChangeStable = useEffectEvent((dirs: Set<string>) => {
    onExpandedDirsChange?.(dirs)
  })
  // biome-ignore lint/correctness/useExhaustiveDependencies: mount-only effect, intentionally empty deps
  useEffect(() => {
    onExpandedDirsChangeStable(expandedDirs)
  }, [])

  const handleExpandedChange = (dirs: Set<string>) => {
    setExpandedDirs(dirs)
    onExpandedDirsChange?.(dirs)
  }

  const {
    data: rootEntries,
    isLoading: rootLoading,
    error: rootError,
  } = useQuery({
    queryKey: ["file-tree", sessionId, ROOT_PATH],
    queryFn: () => sessionsApi.listDir(sessionId!, ROOT_PATH),
    enabled: !!sessionId,
    refetchInterval: isStreaming ? 60_000 : false,
  })

  const handleOpenFile = useEffectEvent(async (path: string, name: string) => {
    if (!sessionId) return
    const currentSessionId = sessionId
    setOpeningFilePath(path)
    setSelectedPath(path)
    try {
      if (enableEditor) {
        // Open in editor
        const { openFile, setFileLoading } = useEditorStore.getState()
        // Create file entry with loading state
        openFile(sessionId, path, "")
        setFileLoading(sessionId, path, true)
        try {
          const content = await apiFetchText(
            `/api/sessions/${encodeURIComponent(sessionId)}/files/${encodeURIComponent(path)}`,
          )
          openFile(sessionId, path, content)
        } catch (error) {
          console.error("Failed to open file:", error)
          alert("打开文件失败")
        } finally {
          setFileLoading(sessionId, path, false)
        }
      } else {
        // Open in preview
        await openFileInPreview(sessionId, path, name, pushArtifact, () => {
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
      <div className="flex items-center gap-2 px-3 py-4 text-sm text-[hsl(var(--muted-foreground))]">
        <Loader2 size={14} className="animate-spin" />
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
      className="border-none bg-transparent"
    >
      {rootEntries.map((entry) =>
        entry.is_dir ? (
          <FolderNode
            key={entry.path}
            entry={entry}
            sessionId={sessionId}
            isStreaming={isStreaming}
            openingFilePath={openingFilePath}
            onOpenFile={handleOpenFile}
          />
        ) : (
          <FileNode
            key={entry.path}
            entry={entry}
            openingFilePath={openingFilePath}
            sessionId={sessionId}
            onOpenFile={handleOpenFile}
          />
        ),
      )}
    </AIFileTree>
  )
}

function FolderNode({
  entry,
  sessionId,
  isStreaming,
  openingFilePath,
  onOpenFile,
}: {
  entry: FileEntry
  sessionId: string
  isStreaming: boolean
  openingFilePath: string | null
  onOpenFile: (path: string, name: string) => Promise<void>
}) {
  return (
    <FileTreeFolder path={entry.path} name={entry.name}>
      <LazyDirChildren
        sessionId={sessionId}
        dirPath={entry.path}
        isStreaming={isStreaming}
        openingFilePath={openingFilePath}
        onOpenFile={onOpenFile}
      />
    </FileTreeFolder>
  )
}

function FileNode({
  entry,
  sessionId,
  openingFilePath,
  onOpenFile,
}: {
  entry: FileEntry
  sessionId: string
  openingFilePath: string | null
  onOpenFile: (path: string, name: string) => Promise<void>
}) {
  const isOpening = openingFilePath === entry.path

  const downloadUrl = getAuthedUrl(`/api/sessions/${sessionId}/files/${encodeURIComponent(entry.path)}`)

  return (
    <FileTreeFile
      path={entry.path}
      name={entry.name}
      className="group"
      onClick={() => void onOpenFile(entry.path, entry.name)}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault()
          void onOpenFile(entry.path, entry.name)
        }
      }}
      >
      {/* Spacer for alignment with folder chevrons */}
      <span className="size-4 shrink-0" />
      <FileTreeIcon>{getFileIcon(entry.name)}</FileTreeIcon>
      <FileTreeName>{entry.name}</FileTreeName>
      {isOpening ? (
        <Loader2 size={12} className="ml-auto shrink-0 animate-spin text-[hsl(var(--muted-foreground))]" />
      ) : (
        <FileTreeActions className="ml-auto shrink-0 opacity-0 transition-opacity group-hover:opacity-100">
          {/* biome-ignore lint/a11y/useKeyWithClickEvents: download action inside FileTreeActions which handles event propagation */}
          <span
            onClick={(e) => {
              e.stopPropagation()
              const a = document.createElement("a")
              a.href = downloadUrl
              a.download = entry.name
              a.click()
            }}
            className="flex cursor-pointer items-center rounded p-1 text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--muted-foreground))/10] hover:text-[hsl(var(--foreground))]"
          >
            <Download size={12} />
          </span>
        </FileTreeActions>
      )}
    </FileTreeFile>
  )
}

function LazyDirChildren({
  sessionId,
  dirPath,
  isStreaming,
  openingFilePath,
  onOpenFile,
}: {
  sessionId: string
  dirPath: string
  isStreaming: boolean
  openingFilePath: string | null
  onOpenFile: (path: string, name: string) => Promise<void>
}) {
  const {
    data: entries,
    isLoading,
    error,
  } = useQuery({
    queryKey: ["file-tree", sessionId, dirPath],
    queryFn: () => sessionsApi.listDir(sessionId, dirPath),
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
    return (
      <div className="px-2 py-1 text-xs text-[hsl(var(--muted-foreground))]">空目录</div>
    )
  }

  return (
    <>
      {entries.map((child) =>
        child.is_dir ? (
          <FolderNode
            key={child.path}
            entry={child}
            sessionId={sessionId}
            isStreaming={isStreaming}
            openingFilePath={openingFilePath}
            onOpenFile={onOpenFile}
          />
        ) : (
          <FileNode
            key={child.path}
            entry={child}
            openingFilePath={openingFilePath}
            sessionId={sessionId}
            onOpenFile={onOpenFile}
          />
        ),
      )}
    </>
  )
}

function EmptyState({ title, description }: { title: string; description: string }) {
  return (
    <div className="flex h-full min-h-[12rem] flex-col items-center justify-center gap-3 px-6 text-center">
      <div className="flex h-10 w-10 items-center justify-center text-[hsl(var(--muted-foreground))]">
        <FolderOpen size={16} />
      </div>
      <div className="space-y-1">
        <div className="text-sm font-medium text-[hsl(var(--foreground))]">{title}</div>
        <div className="text-sm text-[hsl(var(--muted-foreground))]">{description}</div>
      </div>
    </div>
  )
}

function getFileIcon(fileName: string): ReactNode {
  const ext = fileName.split(".").pop()?.toLowerCase() ?? ""
  if (IMAGE_EXTS.has(ext)) return <FileImage className="size-4 text-[hsl(var(--primary))]" />
  if (CODE_EXTS.has(ext)) return <FileCode2 className="size-4 text-[hsl(var(--primary))]" />
  if (ext === "md" || ext === "markdown") return <FileText className="size-4 text-[hsl(var(--primary))]" />
  return <FileIcon className="size-4 text-[hsl(var(--muted-foreground))]" />
}
