import { cn } from "@/lib/utils"
import { sessionsApi, useUiStore } from "@agent/core"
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

type DirState =
  | { status: "idle" | "loading"; entries: FileEntry[] }
  | { status: "ready"; entries: FileEntry[] }
  | { status: "error"; entries: FileEntry[]; error: string }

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
  const sessionIdRef = useRef(sessionId)
  const [dirStates, setDirStates] = useState<Record<string, DirState>>({})
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({})
  const [openingFilePath, setOpeningFilePath] = useState<string | null>(null)

  useEffect(() => {
    sessionIdRef.current = sessionId
  }, [sessionId])

  const loadDir = useEffectEvent(async (dirPath: string) => {
    const sid = sessionIdRef.current
    if (!sid) return

    let shouldLoad = false
    setDirStates((current) => {
      const existing = current[dirPath]
      if (existing && (existing.status === "ready" || existing.status === "loading")) {
        return current
      }

      shouldLoad = true
      return { ...current, [dirPath]: { status: "loading", entries: existing?.entries ?? [] } }
    })

    if (!shouldLoad) return

    try {
      const entries = await sessionsApi.listDir(sid, dirPath)
      if (sessionIdRef.current !== sid) return

      setDirStates((current) => ({ ...current, [dirPath]: { status: "ready", entries } }))
    } catch (error) {
      if (sessionIdRef.current !== sid) return

      const message = error instanceof Error ? error.message : "加载失败"
      setDirStates((current) => ({
        ...current,
        [dirPath]: { status: "error", entries: [], error: message },
      }))
    }
  })

  useEffect(() => {
    setDirStates({})
    setExpandedDirs({})
    setOpeningFilePath(null)

    if (!sessionId) return

    setExpandedDirs({ [ROOT_PATH]: true })
    void loadDir(ROOT_PATH)
  }, [sessionId]) // loadDir is a useEffectEvent — stable ref, must not be in deps

  const handleToggleDir = useEffectEvent(async (entry: FileEntry) => {
    let shouldExpand = false
    setExpandedDirs((current) => {
      shouldExpand = !current[entry.path]
      return { ...current, [entry.path]: shouldExpand }
    })

    if (shouldExpand) {
      void loadDir(entry.path)
    }
  })

  const handleOpenFile = useEffectEvent(async (entry: FileEntry) => {
    const sid = sessionIdRef.current
    if (!sid) return

    setOpeningFilePath(entry.path)
    try {
      await openFileInPreview(sid, entry.path, entry.name, pushArtifact, () => {
        return sessionIdRef.current === sid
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

  const rootState = dirStates[ROOT_PATH]

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--background))]">
      <div className="border-b border-[hsl(var(--border))] px-3 py-2">
        <div className="text-[11px] font-medium tracking-[0.12em] text-[hsl(var(--muted-foreground))] uppercase">
          Workspace
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto py-2">
        {!rootState || rootState.status === "loading" || rootState.status === "idle" ? (
          <StatusRow icon={<Loader2 size={14} className="animate-spin" />} label="加载中..." />
        ) : rootState.status === "error" ? (
          <EmptyState
            icon={<FileText size={16} />}
            title="文件树加载失败"
            description={rootState.error}
          />
        ) : rootState.entries.length === 0 ? (
          <EmptyState
            icon={<FolderOpen size={16} />}
            title="当前工作区为空"
            description="会话产生文件后会显示在这里"
          />
        ) : (
          <div className="flex flex-col">
            {rootState.entries.map((entry) => (
              <TreeNode
                key={entry.path}
                entry={entry}
                depth={0}
                dirStates={dirStates}
                expandedDirs={expandedDirs}
                openingFilePath={openingFilePath}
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
  dirStates: Record<string, DirState>
  expandedDirs: Record<string, boolean>
  openingFilePath: string | null
  onToggleDir: (entry: FileEntry) => Promise<void>
  onOpenFile: (entry: FileEntry) => Promise<void>
}

function TreeNode({
  entry,
  depth,
  dirStates,
  expandedDirs,
  openingFilePath,
  onToggleDir,
  onOpenFile,
}: TreeNodeProps) {
  const isExpanded = expandedDirs[entry.path] ?? false
  const childState = dirStates[entry.path]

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
        onClick={() => void onToggleDir(entry)}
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
        {childState?.status === "loading" ? (
          <Loader2
            size={14}
            className="shrink-0 animate-spin text-[hsl(var(--muted-foreground))]"
          />
        ) : null}
      </button>

      {isExpanded ? (
        childState?.status === "ready" ? (
          childState.entries.length > 0 ? (
            childState.entries.map((childEntry) => (
              <TreeNode
                key={childEntry.path}
                entry={childEntry}
                depth={depth + 1}
                dirStates={dirStates}
                expandedDirs={expandedDirs}
                openingFilePath={openingFilePath}
                onToggleDir={onToggleDir}
                onOpenFile={onOpenFile}
              />
            ))
          ) : (
            <StatusRow icon={<FolderOpen size={14} />} label="空目录" depth={depth + 1} />
          )
        ) : childState?.status === "error" ? (
          <StatusRow icon={<FileText size={14} />} label={childState.error} depth={depth + 1} />
        ) : (
          <StatusRow
            icon={<Loader2 size={14} className="animate-spin" />}
            label="加载中..."
            depth={depth + 1}
          />
        )
      ) : null}
    </div>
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

  if (IMAGE_EXTS.has(ext)) {
    return <FileImage size={14} />
  }

  if (CODE_EXTS.has(ext)) {
    return <FileCode2 size={14} />
  }

  if (ext === "md" || ext === "markdown") {
    return <FileText size={14} />
  }

  return <File size={14} />
}
