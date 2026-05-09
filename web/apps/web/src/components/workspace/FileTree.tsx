import {
  apiFetchText,
  cn,
  getAuthedUrl,
  sessionsApi,
  useChatStore,
  useSessionStore,
  useUiStore,
} from "@bladeai/agent-kit"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import {
  ChevronRight,
  Copy,
  Download,
  Link2,
  Loader2,
  Pencil,
  Trash2,
} from "lucide-react"
import type { ReactNode } from "react"
import { useEffect, useEffectEvent, useRef, useState } from "react"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { useEditorStore } from "@/stores/editor-store"
import { FileTree as AIFileTree, FileTreeActions, FileTreeIcon, FileTreeName } from "../ai-elements/file-tree"
import { openFileInPreview } from "../preview/open-file"

type FileEntry = Awaited<ReturnType<typeof sessionsApi.listDir>>[number]

const ROOT_PATH = "."
const TREE_ROW_CLASS =
  "group flex w-full items-center gap-1 rounded px-2 py-1 text-left transition-colors hover:bg-muted/50"
const FILE_ICON_GROUPS: Record<string, string> = {
  csv: "office",
  doc: "office",
  docx: "office",
  ppt: "office",
  pptx: "office",
  rtf: "office",
  tsv: "office",
  xls: "office",
  xlsx: "office",
  odg: "open-document",
  odp: "open-document",
  ods: "open-document",
  odt: "open-document",
  epub: "document",
  key: "document",
  log: "document",
  markdown: "document",
  md: "document",
  numbers: "document",
  pages: "document",
  pdf: "document",
  tex: "document",
  txt: "document",
  ai: "image",
  avif: "image",
  bmp: "image",
  gif: "image",
  heic: "image",
  heif: "image",
  ico: "image",
  jpeg: "image",
  jpg: "image",
  png: "image",
  psd: "image",
  svg: "image",
  tif: "image",
  tiff: "image",
  webp: "image",
  avi: "video",
  flv: "video",
  m4v: "video",
  mkv: "video",
  mov: "video",
  mp4: "video",
  webm: "video",
  wmv: "video",
  aac: "audio",
  aiff: "audio",
  flac: "audio",
  m4a: "audio",
  mid: "audio",
  mp3: "audio",
  ogg: "audio",
  wav: "audio",
  "7z": "archive",
  bz2: "archive",
  dmg: "archive",
  gz: "archive",
  iso: "archive",
  pkg: "archive",
  rar: "archive",
  tar: "archive",
  tgz: "archive",
  xz: "archive",
  zip: "archive",
  c: "code",
  cpp: "code",
  cs: "code",
  css: "code",
  go: "code",
  h: "code",
  hpp: "code",
  html: "code",
  java: "code",
  js: "code",
  json: "code",
  jsx: "code",
  kt: "code",
  lock: "code",
  php: "code",
  py: "code",
  rb: "code",
  rs: "code",
  scss: "code",
  sh: "code",
  sql: "code",
  svelte: "code",
  swift: "code",
  toml: "code",
  ts: "code",
  tsx: "code",
  vue: "code",
  xml: "code",
  yaml: "code",
  yml: "code",
  zsh: "code",
  db: "data",
  jsonl: "data",
  ndjson: "data",
  parquet: "data",
  plist: "data",
  sqlite: "data",
  otf: "font",
  ttf: "font",
  woff: "font",
  woff2: "font",
  blend: "design",
  fig: "design",
  sketch: "design",
  xd: "design",
  conf: "config",
  env: "config",
  ini: "config",
}

interface FileTreeProps {
  sessionId: string | null
  checkActiveSession?: boolean
  enableEditor?: boolean
  onExpandedDirsChange?: (dirs: Set<string>) => void
  rootPath?: string
  readOnly?: boolean
  onShareFile?: (path: string, name: string) => Promise<void>
  allowDelete?: boolean
}

export function FileTree({
  sessionId,
  checkActiveSession = true,
  enableEditor = false,
  onExpandedDirsChange,
  rootPath = ROOT_PATH,
  readOnly = false,
  onShareFile,
  allowDelete = false,
}: FileTreeProps) {
  const pushArtifact = useUiStore((state) => state.pushArtifact)
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(new Set([rootPath]))
  const [selectedPath, setSelectedPath] = useState<string | undefined>()
  const [openingFilePath, setOpeningFilePath] = useState<string | null>(null)
  const isStreaming = useChatStore((s) => (sessionId ? (s.isStreaming[sessionId] ?? false) : false))
  const queryClient = useQueryClient()
  const prevStreamingRef = useRef(isStreaming)

  const applyExpandedDirs = useEffectEvent((dirs: Set<string>) => {
    setExpandedDirs(dirs)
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
    queryKey: ["file-tree", sessionId, rootPath],
    queryFn: () => sessionsApi.listDir(sessionId!, rootPath),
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
        const { openFile, setFileLoading, syncFileContent } = useEditorStore.getState()
        openFile(sessionId, path, "", true)
        try {
          const content = await apiFetchText(
            `/api/sessions/${encodeURIComponent(sessionId)}/files/${encodeURIComponent(path)}`,
          )
          syncFileContent(sessionId, path, content)
        } catch (error) {
          console.error("Failed to open file:", error)
          alert("打开文件失败")
        } finally {
          setFileLoading(sessionId, path, false)
        }
      } else {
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
}) {
  const queryClient = useQueryClient()
  const isExpanded = expandedDirs.has(entry.path)
  const isSelected = selectedPath === entry.path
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
        <div className={cn(TREE_ROW_CLASS, isSelected && "bg-muted")}>
          <CollapsibleTrigger asChild>
            <button
              type="button"
              className="flex shrink-0 cursor-pointer items-center rounded border-none bg-transparent p-0"
              title={isExpanded ? "收起目录" : "展开目录"}
            >
              <ChevronRight
                className={cn(
                  "size-4 shrink-0 text-[hsl(var(--muted-foreground))] transition-transform",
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
            <TreeActionButton
              disabled={activeAction !== null || !onShareFile}
              onClick={async () => {
                if (!onShareFile) return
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
              title="共享到 .share"
            >
              {activeAction === "share" ? <Loader2 size={12} className="animate-spin" /> : <Link2 size={12} />}
            </TreeActionButton>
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
        <CollapsibleContent>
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
  const queryClient = useQueryClient()
  const renameInputRef = useRef<HTMLInputElement>(null)
  const [isRenaming, setIsRenaming] = useState(false)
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

  return (
    <div className={cn(TREE_ROW_CLASS, isSelected && "bg-muted")}>
      <span className="size-4 shrink-0" />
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
        <button
          type="button"
          className="flex min-w-0 flex-1 cursor-pointer items-center border-none bg-transparent p-0 text-left"
          onClick={() => {
            onSelectPath(entry.path)
            void onOpenFile(entry.path, entry.name)
          }}
        >
          <FileTreeName className="min-w-0 flex-1">{entry.name}</FileTreeName>
          <FileTagList tags={entry.tags} />
        </button>
      )}
      {isOpening ? (
        <Loader2 size={12} className="ml-auto shrink-0 animate-spin text-[hsl(var(--muted-foreground))]" />
      ) : !readOnly ? (
        <FileTreeActions className="ml-auto hidden shrink-0 group-hover:flex">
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
          <TreeActionButton
            disabled={activeAction !== null}
            onClick={() => void handleCopy()}
            title="复制文件"
          >
            {activeAction === "copy" ? <Loader2 size={12} className="animate-spin" /> : <Copy size={12} />}
          </TreeActionButton>
          <TreeActionButton
            disabled={activeAction !== null || !onShareFile}
            onClick={async () => {
              if (!onShareFile) return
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
            title="共享到 .share"
          >
            {activeAction === "share" ? <Loader2 size={12} className="animate-spin" /> : <Link2 size={12} />}
          </TreeActionButton>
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
      ) : allowDelete ? (
        <FileTreeActions className="ml-auto hidden shrink-0 group-hover:flex">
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

function FileTagList({ tags }: { tags?: string[] }) {
  if (!tags || tags.length === 0) return null
  return (
    <span className="ml-2 flex min-w-0 shrink-0 items-center gap-1">
      {tags.map((tag) => (
        <span
          key={tag}
          className="max-w-20 truncate rounded border border-[hsl(var(--border))] bg-[hsl(var(--muted))] px-1.5 py-0.5 text-[10px] leading-none text-[hsl(var(--muted-foreground))]"
          title={tag}
        >
          {tag}
        </span>
      ))}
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
      onClick={onClick}
      title={title}
      className="flex items-center rounded p-1 text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--muted-foreground))/10] hover:text-[hsl(var(--foreground))] disabled:cursor-not-allowed disabled:opacity-50"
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

function getFileIcon(fileName: string): ReactNode {
  const ext = fileName.split(".").pop()?.toLowerCase() ?? ""
  const group = FILE_ICON_GROUPS[ext]
  const src = group ? `/file-icons/${group}/${ext}.png` : "/file-icons/generic-file.png"
  return <FileTypeIcon src={src} alt={`${ext || "file"} 文件`} />
}

function getFolderIcon(): ReactNode {
  return <FileTypeIcon src="/file-icons/folder.png" alt="文件夹" />
}

function FileTypeIcon({ src, alt }: { src: string; alt: string }) {
  return (
    <img
      src={src}
      alt={alt}
      className="size-4 shrink-0 object-contain"
      draggable={false}
      loading="lazy"
    />
  )
}

function getErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message) {
    return error.message
  }
  return fallback
}
