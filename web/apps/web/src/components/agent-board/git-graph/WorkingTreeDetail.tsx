// 未提交变更详情：与 CommitDetail 同构——先看文件清单，点文件再看 diff。
// 差别只有两点：文件清单来自 git status 而不是某个提交，且多了提交说明与提交动作。

import { apiFetchResponse } from "@/agent"
import { useQuery } from "@tanstack/react-query"
import { ArrowLeft, Loader2, Plus, X } from "lucide-react"
import { useCallback, useState } from "react"
import { DiffView } from "./DiffView"

const API = "/api/agent-board"

export interface GitWorkingChange {
  path: string
  index_status: string
  worktree_status: string
  status: "modified" | "staged" | "untracked"
  /** 未跟踪文件与二进制文件没有行数，显示成「新文件」/「二进制」而不是 +0 -0 */
  additions: number | null
  deletions: number | null
  binary: boolean
}

/** 变更条数文案。服务端会截断列表，被截断时要如实显示「已显示 / 总数」。
 *
 * 只有这一个实现：图上的虚节点和右侧详情头都用它，两边各写一份必然会分叉。
 */
export function formatChangeCount(shown: number, total?: number): string {
  if (total !== undefined && total > shown) return `${shown} / ${total} 个文件`
  return `${shown} 个文件`
}

export function formatGitError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  try {
    const parsed = JSON.parse(message) as { detail?: string }
    return parsed.detail || message
  } catch {
    return message
  }
}

export function gitChangeLabel(change: GitWorkingChange) {
  if (change.status === "staged")
    return {
      label: "已添加",
      className:
        "border-[hsl(var(--swf-success)/0.3)] bg-[hsl(var(--swf-success-soft))] text-[hsl(var(--swf-success))]",
    }
  if (change.status === "untracked")
    return {
      label: "新增",
      className: "border-[hsl(var(--swf-warning)/0.3)] bg-[hsl(var(--swf-warning-soft))] text-[hsl(var(--swf-warning))]",
    }
  return {
    label: "修改",
    className:
      "border-[hsl(var(--primary))]/25 bg-[hsl(var(--primary))]/10 text-[hsl(var(--primary))]",
  }
}

async function postGit(url: string, body?: unknown) {
  const resp = await apiFetchResponse(url, {
    method: "POST",
    ...(body === undefined
      ? {}
      : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  })
  if (!resp.ok) throw new Error(await resp.text())
}

async function fetchWorkingFileDiff(projectId: string, path: string) {
  const resp = await apiFetchResponse(
    `${API}/projects/${projectId}/git/diff?path=${encodeURIComponent(path)}`,
  )
  if (!resp.ok) throw new Error(await resp.text())
  return (await resp.json()) as {
    type: "new" | "diff" | "binary"
    content: string
    truncated?: boolean
  }
}

export function WorkingTreeDetail({
  projectId,
  changes,
  changeTotal,
  onClose,
  onRefresh,
}: {
  projectId: string
  changes: GitWorkingChange[]
  /** 服务端截断前的变更总数 */
  changeTotal?: number
  onClose: () => void
  /** 提交/暂存成功后刷新 status 与版本记录 */
  onRefresh: () => void
}) {
  const [message, setMessage] = useState("chore: 更新项目文件")
  const [selectedFile, setSelectedFile] = useState<{ path: string; binary: boolean } | null>(
    null,
  )
  const [actionError, setActionError] = useState("")
  const [actionStatus, setActionStatus] = useState("")
  const [runningAction, setRunningAction] = useState<"stage" | "commit" | null>(null)
  const [stagingPath, setStagingPath] = useState<string | null>(null)

  const diffQuery = useQuery({
    // 二进制文件后端也只会回一个空壳，和提交详情一样直接跳过请求
    queryKey: ["agent-board", "git-diff", projectId, selectedFile?.path],
    queryFn: () => fetchWorkingFileDiff(projectId, (selectedFile as { path: string }).path),
    enabled: !!selectedFile && !selectedFile.binary,
  })

  const stagedCount = changes.filter(
    (change) => change.index_status !== " " && change.index_status !== "?",
  ).length
  const canCommit = stagedCount > 0 && !!message.trim()
  // 任何一个 git 写操作在跑时其他按钮全禁用：并发的 add/commit 会撞 index.lock
  const busy = runningAction !== null || stagingPath !== null

  const runAction = useCallback(
    async (action: "stage" | "commit") => {
      setRunningAction(action)
      setActionError("")
      setActionStatus("")
      try {
        if (action === "stage") {
          await postGit(`${API}/projects/${projectId}/git/stage`)
          setActionStatus("已添加变更")
        } else {
          await postGit(`${API}/projects/${projectId}/git/commit-push`, {
            message: message.trim(),
          })
          setActionStatus("已提交")
          setSelectedFile(null)
        }
        onRefresh()
      } catch (error) {
        setActionError(formatGitError(error))
      } finally {
        setRunningAction(null)
      }
    },
    [message, onRefresh, projectId],
  )

  const stageOne = useCallback(
    async (path: string) => {
      setStagingPath(path)
      setActionError("")
      setActionStatus("")
      try {
        await postGit(`${API}/projects/${projectId}/git/stage-file`, { path })
        setActionStatus(`已添加 ${path}`)
        // onRefresh 会把 status / diff / 版本记录一起作废——暂存把 diff 从工作区
        // 挪到暂存区，缓存的旧 diff 同样过期
        onRefresh()
      } catch (error) {
        setActionError(formatGitError(error))
      } finally {
        setStagingPath(null)
      }
    },
    [onRefresh, projectId],
  )

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex items-center justify-between gap-2 border-b border-[hsl(var(--border))] bg-[hsl(var(--muted))]/50 px-3.5 py-2">
        {selectedFile ? (
          <button
            type="button"
            className="flex min-w-0 items-center gap-1.5 text-xs font-semibold text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
            onClick={() => setSelectedFile(null)}
          >
            <ArrowLeft size={12} className="shrink-0" />
            <span className="path-ellipsis-start font-mono">
              <span dir="ltr">{selectedFile.path}</span>
            </span>
          </button>
        ) : (
          <span className="truncate text-xs font-semibold">
            未提交的变更
            <span className="ml-2 text-[hsl(var(--muted-foreground))]">
              {formatChangeCount(changes.length, changeTotal)}
            </span>
          </span>
        )}
        <button
          type="button"
          className="grid h-5 w-5 shrink-0 place-items-center text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
          onClick={onClose}
        >
          <X size={12} />
        </button>
      </div>

      {selectedFile ? (
        <div className="min-h-0 flex-1 overflow-auto">
          {selectedFile.binary ? (
            <DiffView type="binary" content="" />
          ) : diffQuery.isLoading ? (
            <div className="flex items-center gap-2 p-3.5 text-xs text-[hsl(var(--muted-foreground))]">
              <Loader2 size={12} className="animate-spin" /> 加载中...
            </div>
          ) : diffQuery.isError ? (
            <p className="p-3.5 text-xs text-[hsl(var(--swf-danger))]">加载失败</p>
          ) : (
            <DiffView
              type={diffQuery.data?.type ?? "diff"}
              content={diffQuery.data?.content ?? ""}
              truncated={diffQuery.data?.truncated}
            />
          )}
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-3.5">
          <div className="grid gap-3 [align-content:start]">
            <textarea
              className="min-h-14 resize-none border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-2.5 py-1.5 text-sm outline-none focus:ring-1 focus:ring-[hsl(var(--ring))]"
              rows={2}
              placeholder="提交说明"
              value={message}
              onChange={(event) => setMessage(event.target.value)}
            />
            <div className="flex gap-2">
              <button
                type="button"
                className="flex-1 border border-[hsl(var(--primary))]/30 px-2 py-1.5 text-xs font-bold text-[hsl(var(--primary))] hover:bg-[hsl(var(--primary))]/10 disabled:cursor-not-allowed disabled:opacity-50"
                disabled={changes.length === 0 || busy}
                onClick={() => void runAction("stage")}
              >
                {runningAction === "stage" ? "添加中..." : "添加全部变更"}
              </button>
              <button
                type="button"
                className="flex-1 bg-[hsl(var(--primary))] px-2 py-1.5 text-xs font-extrabold text-[hsl(var(--primary-foreground))] hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
                disabled={!canCommit || busy}
                title={stagedCount === 0 ? "请先添加变更，再提交" : undefined}
                onClick={() => void runAction("commit")}
              >
                {runningAction === "commit" ? "提交中..." : "提交"}
              </button>
            </div>
            {actionError ? (
              <p className="border border-[hsl(var(--swf-danger)/0.3)] bg-[hsl(var(--swf-danger-soft))] px-2 py-1 text-xs text-[hsl(var(--swf-danger))]">
                {actionError}
              </p>
            ) : null}
            {actionStatus ? (
              <p className="border border-[hsl(var(--swf-success)/0.3)] bg-[hsl(var(--swf-success-soft))] px-2 py-1 text-xs text-[hsl(var(--swf-success))]">
                {actionStatus}
              </p>
            ) : null}

            {/* grid item 默认 min-width:auto，长路径会把整行撑出面板，
                省略号也就永远不触发——这一层和下面的行都必须显式 min-w-0 */}
            {changeTotal !== undefined && changeTotal > changes.length ? (
              <p className="border border-[hsl(var(--border))] bg-[hsl(var(--muted))] px-2 py-1 text-xs text-[hsl(var(--muted-foreground))]">
                变更太多，只列出前 {changes.length} 个。「添加全部变更」和「提交」仍然覆盖
                全部 {changeTotal} 个。
              </p>
            ) : null}

            <div className="grid min-w-0 gap-1">
              {changes.map((change) => {
                const label = gitChangeLabel(change)
                const canStage = change.status !== "staged"
                return (
                  <div
                    key={`${change.index_status}${change.worktree_status}:${change.path}`}
                    className="flex min-w-0 items-center gap-2 border border-[hsl(var(--border))] bg-[hsl(var(--card))] hover:bg-[hsl(var(--muted))]"
                  >
                    <button
                      type="button"
                      className="flex min-w-0 flex-1 items-center justify-between gap-2 px-2.5 py-1.5 text-left font-mono text-xs"
                      onClick={() =>
                        setSelectedFile({ path: change.path, binary: change.binary })
                      }
                    >
                      <span className="path-ellipsis-start" title={change.path}>
                        <span dir="ltr">{change.path}</span>
                      </span>
                      <span className="flex shrink-0 items-center gap-1.5">
                        {change.binary ? (
                          <span className="text-[hsl(var(--muted-foreground))]">二进制</span>
                        ) : change.status === "untracked" ? (
                          <span className="text-[hsl(var(--muted-foreground))]">新文件</span>
                        ) : change.additions === null ? null : (
                          <span>
                            <span className="text-[hsl(var(--swf-success))]">+{change.additions}</span>{" "}
                            <span className="text-[hsl(var(--swf-danger))]">-{change.deletions}</span>
                          </span>
                        )}
                        <span
                          className={`border px-1.5 py-0.5 font-sans text-[10px] font-semibold ${label.className}`}
                        >
                          {label.label}
                        </span>
                      </span>
                    </button>
                    {canStage ? (
                      <button
                        type="button"
                        className="grid h-6 w-6 shrink-0 place-items-center text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))] disabled:cursor-not-allowed disabled:opacity-50"
                        title="添加到已暂存"
                        disabled={busy}
                        onClick={() => void stageOne(change.path)}
                      >
                        {stagingPath === change.path ? (
                          <Loader2 size={12} className="animate-spin" />
                        ) : (
                          <Plus size={12} />
                        )}
                      </button>
                    ) : (
                      <span className="w-6 shrink-0" />
                    )}
                  </div>
                )
              })}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
