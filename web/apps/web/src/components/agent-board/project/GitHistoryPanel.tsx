import { getAgentSession, sendSessionMessage, useSessionState, useUiStore } from "@/agent"
import { fetchGitStatus, formatGitError, initProjectGit } from "@/components/agent-board/api/git"
import type { AgentBoardProject } from "@/components/agent-board/api/types"
import { BranchSwitcher } from "@/components/agent-board/git-graph/BranchSwitcher"
import { GitGraphSection } from "@/components/agent-board/git-graph/GitGraphSection"
import { queryKeys } from "@/lib/query-keys"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { Loader2, RefreshCw } from "lucide-react"
import { useCallback, useEffect, useRef, useState } from "react"
import { toast } from "sonner"

export interface GitPanelRestoreSession {
  id: string
}

function useRefreshGitOnTurnEnd(
  projectId: string,
  sessionId: string | null,
  runningWorkerCount = 0,
) {
  const queryClient = useQueryClient()
  const streaming = useSessionState(sessionId, (s) => s.isStreaming)
  const prevStreaming = useRef(streaming)
  const prevWorkerCount = useRef(runningWorkerCount)
  useEffect(() => {
    const turnEnded = prevStreaming.current && !streaming
    const workerFinished = runningWorkerCount < prevWorkerCount.current
    if ((turnEnded || workerFinished) && projectId) {
      void queryClient.invalidateQueries({ queryKey: queryKeys.agentBoard.gitStatus(projectId) })
      void queryClient.invalidateQueries({ queryKey: queryKeys.agentBoard.gitDiff(projectId) })
      void queryClient.resetQueries({ queryKey: queryKeys.agentBoard.gitLog(projectId) })
    }
    prevStreaming.current = streaming
    prevWorkerCount.current = runningWorkerCount
  }, [projectId, queryClient, streaming, runningWorkerCount])
}

export function GitHistoryPanel({
  project,
  sessionId = null,
  runningWorkerCount = 0,
  restoreSession = null,
}: {
  project: Pick<AgentBoardProject, "id" | "workspace_path"> | null
  sessionId?: string | null
  runningWorkerCount?: number
  restoreSession?: GitPanelRestoreSession | null
}) {
  const queryClient = useQueryClient()
  const projectId = project?.id ? String(project.id) : ""
  useRefreshGitOnTurnEnd(projectId, sessionId, runningWorkerCount)
  const [initRunning, setInitRunning] = useState(false)
  const [initError, setInitError] = useState("")

  const sessionStreaming = useSessionState(sessionId, (state) => state.isStreaming)

  const gitQuery = useQuery({
    queryKey: queryKeys.agentBoard.gitStatus(projectId),
    queryFn: () => fetchGitStatus(projectId),
    enabled: !!projectId,
  })
  const gitStatus = gitQuery.data ?? null

  const refreshGit = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.agentBoard.gitStatus(projectId) })
    void queryClient.invalidateQueries({ queryKey: queryKeys.agentBoard.gitDiff(projectId) })
    void queryClient.resetQueries({ queryKey: queryKeys.agentBoard.gitLog(projectId) })
  }, [projectId, queryClient])

  const refreshAfterCheckout = useCallback(() => {
    refreshGit()
    void queryClient.invalidateQueries()
    useUiStore.getState().clearArtifacts()
  }, [queryClient, refreshGit])

  const runInit = useCallback(async () => {
    setInitRunning(true)
    setInitError("")
    try {
      await initProjectGit(projectId)
      refreshGit()
    } catch (error) {
      setInitError(formatGitError(error))
    } finally {
      setInitRunning(false)
    }
  }, [projectId, refreshGit])

  const restoreDisabledReason = restoreSession ? null : "请先打开一个对话"
  const switchBranchDisabledReason =
    runningWorkerCount > 0 || sessionStreaming
      ? "智能体正在工作中，请等它完成后再切换分支"
      : null
  const handleRestore = useCallback(
    async (shortSha: string) => {
      if (!restoreSession) return
      if (getAgentSession(restoreSession.id)?.getState().isStreaming) {
        toast.error("智能体正在工作中，请等它完成后再恢复")
        return
      }
      let accepted = false
      try {
        accepted = await sendSessionMessage(
          restoreSession.id,
          `请把项目恢复到版本 ${shortSha} 的状态。如果当前有未提交的改动，恢复完成后这些改动必须仍以未提交的状态保留在工作区里；如果无法保证（比如和恢复内容有冲突），先询问我该怎么处理，再继续操作。`,
          "executing",
        )
      } catch {
        toast.error("恢复指令发送失败，请重试")
        return
      }
      if (accepted) {
        toast.success("恢复指令已发送给智能体")
      } else {
        toast.error("恢复指令没有发出，请等当前回复结束后再试")
      }
    },
    [restoreSession],
  )

  if (!project) {
    return (
      <div className="grid h-full place-items-center text-sm text-muted-foreground">
        项目加载中...
      </div>
    )
  }

  if (gitQuery.isLoading) {
    return (
      <div className="flex items-center gap-2 p-3.5 text-sm text-muted-foreground">
        <Loader2 size={14} className="animate-spin" /> 正在读取版本记录...
      </div>
    )
  }

  if (gitQuery.isError) {
    return (
      <div className="grid justify-items-center gap-2 p-3.5 text-sm text-muted-foreground">
        <span>项目状态读取失败，未提交的变更暂时无法显示。</span>
        <button
          type="button"
          className="border border-border px-3 py-1 text-xs font-semibold hover:bg-muted"
          onClick={() => void gitQuery.refetch()}
        >
          重试
        </button>
      </div>
    )
  }

  if (gitStatus && !gitStatus.is_git) {
    return (
      <div className="grid gap-3 p-4">
        <strong className="text-sm">当前项目还没有开始记录版本</strong>
        <p className="text-sm text-muted-foreground">
          开始记录后，每次改动都可以存成一个版本，随时回到之前的状态。
        </p>
        <button
          type="button"
          className="w-fit bg-primary px-3 py-2 text-sm font-bold text-primary-foreground disabled:opacity-60"
          disabled={initRunning}
          onClick={() => void runInit()}
        >
          {initRunning ? "初始化中..." : "开始记录版本"}
        </button>
        {initError ? (
          <p className="border border-[hsl(var(--swf-danger)/0.3)] bg-[hsl(var(--swf-danger-soft))] px-2 py-1 text-xs text-[hsl(var(--swf-danger))]">
            {initError}
          </p>
        ) : null}
      </div>
    )
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-card">
      <div className="factory-git-section-header flex shrink-0 items-center gap-2 border-b border-border px-3 py-2">
        <BranchSwitcher
          projectId={projectId}
          branch={gitStatus?.branch ?? ""}
          onSwitched={refreshAfterCheckout}
          disabledReason={switchBranchDisabledReason}
        />
        <span
          className={`shrink-0 border px-1.5 py-0.5 text-[10px] font-semibold ${
            gitStatus?.has_project_repo
              ? "border-[hsl(var(--swf-success)/0.3)] bg-[hsl(var(--swf-success-soft))] text-[hsl(var(--swf-success))]"
              : "border-[hsl(var(--swf-warning)/0.3)] bg-[hsl(var(--swf-warning-soft))] text-[hsl(var(--swf-warning))]"
          }`}
        >
          {gitStatus?.has_project_repo ? "有远端地址" : "本地仓库"}
        </span>
        <button
          type="button"
          className="ml-auto grid h-6 w-6 shrink-0 place-items-center text-muted-foreground hover:bg-muted hover:text-foreground"
          title="刷新"
          onClick={refreshGit}
        >
          <RefreshCw size={14} className={gitQuery.isFetching ? "animate-spin" : ""} />
        </button>
      </div>
      <div className="min-h-0 flex-1">
        <GitGraphSection
          projectId={projectId}
          changes={gitStatus?.changes ?? []}
          changeTotal={gitStatus?.total_count}
          onRefresh={refreshGit}
          onRestore={handleRestore}
          restoreDisabledReason={restoreDisabledReason}
        />
      </div>
    </div>
  )
}
