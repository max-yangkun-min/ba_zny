import { TopicAssetSubmitDialog, useTopicAssetSubmissionAccess } from "@blade-hq/agent-react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { Loader2 } from "lucide-react"
import { useEffect, useEffectEvent, useRef, useState } from "react"
import { toast } from "sonner"
import { topicAssetsKey } from "@/components/chat-groups/topic-utils"
import * as sessionsApi from "../../api/sessions"
import { apiFetchText } from "../../api/client"
import { openSessionFileInPreview } from "../../lib/open-session-file"
import { useSessionState } from "../../runtime/use-agent-session"
import { useSessionStore } from "../../stores/session-store"
import { useUiStore } from "../../stores/ui-store"
import { FileTree as AIFileTree } from "../ai-elements/file-tree"
import { FileNode } from "./file-tree/FileNode"
import { FolderNode } from "./file-tree/FolderNode"
import { EmptyState } from "./file-tree/TreeParts"
import type { ListDirFn } from "./file-tree/types"

export { FileTagList, FileTagTooltip } from "./file-tree/FileTags"

const ROOT_PATH = "."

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
  const topicAccess = useTopicAssetSubmissionAccess(readOnly ? null : sessionId)
  const topicId = topicAccess.data?.id
  const [topicSubmitPath, setTopicSubmitPath] = useState<string | null>(null)
  const pushArtifact = useUiStore((state) => state.pushArtifact)
  const [internalExpandedDirs, setInternalExpandedDirs] = useState<Set<string>>(
    () => new Set(defaultExpandedDirs ?? [rootPath]),
  )
  const expandedDirs = controlledExpandedDirs ?? internalExpandedDirs
  const [selectedPath, setSelectedPath] = useState<string | undefined>()
  const [openingFilePath, setOpeningFilePath] = useState<string | null>(null)
  const isStreaming = useSessionState(sessionId, (s) => s.isStreaming)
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
    // 不轮询：工作区变化由 workspace 事件推送并失效 ["file-tree", sessionId]，
    // 一轮回复结束时上面的 effect 再兜底刷新一次。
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
        toast.error("enableEditor 需在宿主应用中提供 onOpenFile")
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
      <div className="flex items-center gap-1.5 px-2 py-2 text-[11px] text-muted-foreground">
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
    <>
    {topicSubmitPath && topicId ? <TopicAssetSubmitDialog key={`${sessionId}:${topicSubmitPath}`} sessionId={sessionId} topicId={topicId} path={topicSubmitPath} onClose={() => setTopicSubmitPath(null)} onSubmitted={() => { toast.success("已提交到主题资产"); void queryClient.invalidateQueries({ queryKey: topicAssetsKey(topicId) }) }} /> : null}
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
            onOpenFile={handleOpenFile}
            onSelectPath={handleSelect}
            onToggleDir={toggleExpandedDir}
            onTreePathChange={handleTreePathChange}
            openingFilePath={openingFilePath}
            selectedPath={selectedPath}
            sessionId={sessionId}
            readOnly={readOnly}
            onShareFile={onShareFile}
            onSubmitTopicAsset={topicAccess.data ? setTopicSubmitPath : undefined}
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
            onSubmitTopicAsset={topicAccess.data ? setTopicSubmitPath : undefined}
            allowDelete={allowDelete}
          />
        ),
      )}
    </AIFileTree>
    </>
  )
}
