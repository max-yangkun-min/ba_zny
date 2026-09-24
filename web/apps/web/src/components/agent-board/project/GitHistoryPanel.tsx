import { getSocket, useChatStore, useUiStore } from "@/agent"
import { fetchGitStatus, formatGitError, initProjectGit } from "@/components/agent-board/api/git"
import type { AgentBoardProject } from "@/components/agent-board/api/types"
import { BranchSwitcher } from "@/components/agent-board/git-graph/BranchSwitcher"
import { GitGraphSection } from "@/components/agent-board/git-graph/GitGraphSection"
import { queryKeys } from "@/lib/query-keys"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { Loader2, RefreshCw } from "lucide-react"
import { useCallback, useEffect, useRef, useState } from "react"
import { toast } from "sonner"

// 前台会话一律运行在项目共享目录（#1425 移除了独立 worktree 会话），恢复只需知道会话 ID
export interface GitPanelRestoreSession {
  id: string
}

/** 智能体一轮对话结束（可能提交/恢复了版本）后，自动刷新 git 状态与版本记录。
 *
 * 两个信号都要听：当前查看会话的流式下降沿，以及项目里运行中的看板任务数下降
 * ——用户停留在主会话时，后台任务提交的版本否则永远不会出现在面板里。
 */
function useRefreshGitOnTurnEnd(
  projectId: string,
  sessionId: string | null,
  runningWorkerCount = 0,
) {
  const queryClient = useQueryClient()
  const streaming = useChatStore((s) => (sessionId ? (s.isStreaming[sessionId] ?? false) : false))
  // 需要检测外部 store 状态的下降沿（true→false），ref+effect 是标准做法
  const prevStreaming = useRef(streaming)
  const prevWorkerCount = useRef(runningWorkerCount)
  useEffect(() => {
    const turnEnded = prevStreaming.current && !streaming
    const workerFinished = runningWorkerCount < prevWorkerCount.current
    if ((turnEnded || workerFinished) && projectId) {
      void queryClient.invalidateQueries({ queryKey: queryKeys.agentBoard.gitStatus(projectId) })
      // 打开着的工作区 diff 同样过期了，不作废会一直显示改动前的内容
      void queryClient.invalidateQueries({ queryKey: queryKeys.agentBoard.gitDiff(projectId) })
      // 版本记录必须 reset 而非 invalidate：后续页带着旧 head 快照参数，直接重拉会混出两代历史
      void queryClient.resetQueries({ queryKey: queryKeys.agentBoard.gitLog(projectId) })
    }
    prevStreaming.current = streaming
    prevWorkerCount.current = runningWorkerCount
  }, [projectId, queryClient, streaming, runningWorkerCount])
}

/** 版本记录：左侧提交图（顶上是未提交变更的虚节点），点开节点后右侧显示文件变化。 */
export function GitHistoryPanel({
  project,
  sessionId = null,
  runningWorkerCount = 0,
  restoreSession = null,
}: {
  project: Pick<AgentBoardProject, "id" | "workspace_path"> | null
  /** 当前查看的会话（含只读的看板后台会话），用于对话轮次结束后自动刷新 */
  sessionId?: string | null
  /** 项目里运行中的看板任务数，任一任务结束也触发刷新 */
  runningWorkerCount?: number
  /** 可作为恢复目标的会话；只读围观会话传 null，恢复禁用但刷新照常 */
  restoreSession?: GitPanelRestoreSession | null
}) {
  const queryClient = useQueryClient()
  const projectId = project?.id ? String(project.id) : ""
  useRefreshGitOnTurnEnd(projectId, sessionId, runningWorkerCount)
  const [initRunning, setInitRunning] = useState(false)
  const [initError, setInitError] = useState("")

  const sessionStreaming = useChatStore((state) =>
    sessionId ? (state.isStreaming[sessionId] ?? false) : false,
  )

  const gitQuery = useQuery({
    queryKey: queryKeys.agentBoard.gitStatus(projectId),
    queryFn: () => fetchGitStatus(projectId),
    enabled: !!projectId,
  })
  const gitStatus = gitQuery.data ?? null

  const refreshGit = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.agentBoard.gitStatus(projectId) })
    void queryClient.invalidateQueries({ queryKey: queryKeys.agentBoard.gitDiff(projectId) })
    // reset 而非 invalidate：后续页带着旧 head 快照参数，直接重拉会混出两代历史
    void queryClient.resetQueries({ queryKey: queryKeys.agentBoard.gitLog(projectId) })
  }, [projectId, queryClient])

  // 切分支等于整个工作区换了一版，不只是 git 视图变了。工作区内容散在好几族
  // query key 里（dir-entries 两种形状、ls、file-tree……），逐族列举已经漏过两次，
  // 所以这里不再枚举：直接全量失效。切分支是低频且明确的动作，多刷几次远比继续
  // 漏掉某一族划算。
  const refreshAfterCheckout = useCallback(() => {
    // git-log 必须 reset 而非 invalidate（分页带着旧 head 快照），所以先走它
    refreshGit()
    void queryClient.invalidateQueries()
    // 预览里的文件内容是随产物一起进 store 的快照，不会自己回源。切分支后它属于
    // 另一条分支：留着不仅显示错的，用户在上面改一行再保存，会把旧分支的整份内容
    // 覆盖到新分支上。这里直接关掉，让用户重新打开。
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
  // 智能体正在写文件时切分支必然打架。看板后台任务和当前对话的流式两个信号都要听
  // ——只看 runningWorkerCount 的话，用户在主对话里让智能体改着文件时门禁是空的。
  const switchBranchDisabledReason =
    runningWorkerCount > 0 || sessionStreaming
      ? "智能体正在工作中，请等它完成后再切换分支"
      : null
  const handleRestore = useCallback(
    async (shortSha: string) => {
      if (!restoreSession) return
      // 直接经 socket 发送独立消息，不经过共享输入框——避免把用户没发出去的草稿一并带上
      if (useChatStore.getState().isStreaming[restoreSession.id]) {
        toast.error("智能体正在工作中，请等它完成后再恢复")
        return
      }
      try {
        // 指令只带经过校验的 SHA。提交标题是仓库数据（导入的仓库可能被恶意构造），
        // 拼进指令等于把不可信内容提升为用户指示
        await getSocket().send(
          restoreSession.id,
          `请把项目恢复到版本 ${shortSha} 的状态。如果当前有未提交的改动，恢复完成后这些改动必须仍以未提交的状态保留在工作区里；如果无法保证（比如和恢复内容有冲突），先询问我该怎么处理，再继续操作。`,
          "executing",
        )
      } catch {
        toast.error("恢复指令发送失败，请重试")
        return
      }
      // send 在会话恰好转为工作中时会静默放弃发送；只有真正进入流式才算发出
      if (useChatStore.getState().isStreaming[restoreSession.id]) {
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

  // 没有 .git 时既没有版本记录也没有变更可提交，整块面板只剩初始化入口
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
