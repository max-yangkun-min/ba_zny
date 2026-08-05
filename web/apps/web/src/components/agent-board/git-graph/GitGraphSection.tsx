// 版本记录（提交历史 GRAPH）：分页加载 + 虚拟列表，滚到哪渲染到哪。
// 点击版本懒加载文件清单，再点文件懒加载单文件 diff；恢复版本走会话指令预填。

import { apiFetchResponse } from "@/agent"
import { useInfiniteQuery, useQuery } from "@tanstack/react-query"
import { useVirtualizer } from "@tanstack/react-virtual"
import { ArrowLeft, Loader2, Undo2, X } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import { DiffView } from "./DiffView"
import { layoutGraphRows, type GraphRowLayout } from "./lanes"

const API = "/api/agent-board"
const PAGE_SIZE = 100
const ROW_HEIGHT = 30
const LANE_WIDTH = 14
const LANE_COLORS = ["#3b82f6", "#f59e0b", "#10b981", "#a855f7", "#ef4444", "#06b6d4"]

interface GitLogCommit {
  sha: string
  parents: string[]
  author: string
  date: number
  refs: string[]
  subject: string
}

interface GitCommitDetail {
  sha: string
  parents: string[]
  author: string
  date: number
  subject: string
  body: string
  files: { path: string; additions: number; deletions: number; binary: boolean }[]
  truncated_files: number
}

interface GitLogPage {
  commits: GitLogCommit[]
  next_cursor: number | null
  /** 首页解析出的 HEAD 快照；后续页带上它，避免浏览期间新提交打乱 skip 游标 */
  head: string | null
}

async function fetchGitLog(projectId: string, cursor: number, head: string | null) {
  const headParam = head ? `&head=${head}` : ""
  const resp = await apiFetchResponse(
    `${API}/projects/${projectId}/git/log?cursor=${cursor}&limit=${PAGE_SIZE}${headParam}`,
  )
  if (!resp.ok) throw new Error(await resp.text())
  return (await resp.json()) as GitLogPage
}

async function fetchCommitDetail(projectId: string, sha: string) {
  const resp = await apiFetchResponse(`${API}/projects/${projectId}/git/commits/${sha}`)
  if (!resp.ok) throw new Error(await resp.text())
  return (await resp.json()) as GitCommitDetail
}

async function fetchCommitFileDiff(projectId: string, sha: string, path: string) {
  const resp = await apiFetchResponse(
    `${API}/projects/${projectId}/git/commits/${sha}/diff?path=${encodeURIComponent(path)}`,
  )
  if (!resp.ok) throw new Error(await resp.text())
  return (await resp.json()) as {
    type: "diff" | "binary"
    content: string
    truncated: boolean
  }
}

function formatRelativeTime(unixSeconds: number) {
  if (!unixSeconds) return ""
  const diff = Date.now() - unixSeconds * 1000
  const minute = 60 * 1000
  const hour = 60 * minute
  const day = 24 * hour
  if (diff < minute) return "刚刚"
  if (diff < hour) return `${Math.max(1, Math.round(diff / minute))} 分钟前`
  if (diff < day) return `${Math.round(diff / hour)} 小时前`
  if (diff < 30 * day) return `${Math.round(diff / day)} 天前`
  return new Date(unixSeconds * 1000).toLocaleDateString("zh-CN")
}

function laneColor(lane: number) {
  return LANE_COLORS[lane % LANE_COLORS.length]
}

function GraphRowSvg({
  row,
  height,
  width,
}: {
  row: GraphRowLayout
  height: number
  width: number
}) {
  const mid = height / 2
  const x = (lane: number) => lane * LANE_WIDTH + LANE_WIDTH / 2
  const nodeX = x(row.lane)
  return (
    <svg
      width={width}
      height={height}
      className="shrink-0"
      role="presentation"
      aria-hidden
    >
      {row.passLanesTop.map((lane) => (
        <line
          key={`t${lane}`}
          x1={x(lane)}
          y1={0}
          x2={x(lane)}
          y2={mid}
          stroke={laneColor(lane)}
          strokeWidth={1.5}
        />
      ))}
      {row.passLanesBottom.map((lane) => (
        <line
          key={`b${lane}`}
          x1={x(lane)}
          y1={mid}
          x2={x(lane)}
          y2={height}
          stroke={laneColor(lane)}
          strokeWidth={1.5}
        />
      ))}
      {row.mergeFrom.map((lane) => (
        <path
          key={`m${lane}`}
          d={`M ${x(lane)} 0 C ${x(lane)} ${mid}, ${nodeX} 0, ${nodeX} ${mid}`}
          stroke={laneColor(lane)}
          strokeWidth={1.5}
          fill="none"
        />
      ))}
      {row.forkTo.map((lane) => (
        <path
          key={`f${lane}`}
          d={`M ${nodeX} ${mid} C ${nodeX} ${height}, ${x(lane)} ${mid}, ${x(lane)} ${height}`}
          stroke={laneColor(lane)}
          strokeWidth={1.5}
          fill="none"
        />
      ))}
      {row.hasIncoming ? (
        <line
          x1={nodeX}
          y1={0}
          x2={nodeX}
          y2={mid}
          stroke={laneColor(row.lane)}
          strokeWidth={1.5}
        />
      ) : null}
      {row.hasParent ? (
        <line
          x1={nodeX}
          y1={mid}
          x2={nodeX}
          y2={height}
          stroke={laneColor(row.lane)}
          strokeWidth={1.5}
        />
      ) : null}
      <circle cx={nodeX} cy={mid} r={4} fill={laneColor(row.lane)} />
    </svg>
  )
}

function CommitDetail({
  projectId,
  commit,
  onClose,
  onRestore,
  restoreDisabledReason,
}: {
  projectId: string
  commit: GitLogCommit
  onClose: () => void
  onRestore: (sha: string) => void
  restoreDisabledReason: string | null
}) {
  const sha = commit.sha
  const [selectedFile, setSelectedFile] = useState<{ path: string; binary: boolean } | null>(null)

  // 元信息（作者/时间/说明）列表里已经有了，这里只懒加载文件清单
  const detailQuery = useQuery({
    queryKey: ["agent-board", "git-commit", projectId, sha],
    queryFn: () => fetchCommitDetail(projectId, sha),
  })
  const diffQuery = useQuery({
    queryKey: ["agent-board", "git-commit-diff", projectId, sha, selectedFile?.path],
    queryFn: () => fetchCommitFileDiff(projectId, sha, selectedFile!.path),
    enabled: !!selectedFile && !selectedFile.binary,
  })

  const detail = detailQuery.data
  const shortSha = sha.slice(0, 7)

  return (
    <div className="flex min-h-0 w-[46%] min-w-64 shrink-0 flex-col border-l border-[hsl(var(--border))]">
      <div className="flex items-center justify-between gap-2 border-b border-[hsl(var(--border))] bg-[hsl(var(--muted))]/50 px-3.5 py-2">
        {selectedFile ? (
          <button
            type="button"
            className="flex min-w-0 items-center gap-1.5 text-xs font-semibold text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
            onClick={() => setSelectedFile(null)}
          >
            <ArrowLeft size={12} className="shrink-0" />
            <span className="truncate font-mono">{selectedFile.path}</span>
          </button>
        ) : (
          <span className="truncate text-xs font-semibold">
            {commit.subject}
            <span className="ml-2 font-mono text-[hsl(var(--muted-foreground))]">{shortSha}</span>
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
        <div className="min-h-0 flex-1 overflow-hidden">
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
            <div className="text-xs text-[hsl(var(--muted-foreground))]">
              {commit.author} · {formatRelativeTime(commit.date)}
            </div>
            {detail?.body ? (
              <p className="whitespace-pre-wrap break-words border border-[hsl(var(--border))] bg-[hsl(var(--muted))]/40 px-3 py-2 text-xs">
                {detail.body}
              </p>
            ) : null}
            <button
              type="button"
              className="flex w-fit items-center gap-1.5 border border-[hsl(var(--primary))]/30 px-3 py-1.5 text-xs font-semibold text-[hsl(var(--primary))] hover:bg-[hsl(var(--primary))]/10 disabled:cursor-not-allowed disabled:opacity-50"
              disabled={!!restoreDisabledReason}
              title={restoreDisabledReason ?? undefined}
              onClick={() => onRestore(sha)}
            >
              <Undo2 size={13} />
              恢复到这个版本
            </button>
            {detailQuery.isLoading ? (
              <div className="flex items-center gap-2 text-xs text-[hsl(var(--muted-foreground))]">
                <Loader2 size={12} className="animate-spin" /> 正在读取改动的文件...
              </div>
            ) : detailQuery.isError || !detail ? (
              <p className="text-xs text-[hsl(var(--swf-danger))]">改动的文件读取失败</p>
            ) : (
              <div className="grid gap-1">
                {detail.files.map((file) => (
                  <button
                    key={file.path}
                    type="button"
                    className="flex items-center justify-between gap-2 border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-2.5 py-1.5 text-left font-mono text-xs hover:bg-[hsl(var(--muted))]"
                    onClick={() => setSelectedFile({ path: file.path, binary: file.binary })}
                  >
                    <span className="truncate">{file.path}</span>
                    {file.binary ? (
                      <span className="shrink-0 text-[hsl(var(--muted-foreground))]">二进制</span>
                    ) : (
                      <span className="shrink-0">
                        <span className="text-[hsl(var(--swf-success))]">+{file.additions}</span>{" "}
                        <span className="text-[hsl(var(--swf-danger))]">-{file.deletions}</span>
                      </span>
                    )}
                  </button>
                ))}
                {detail.truncated_files > 0 ? (
                  <p className="px-2.5 py-1.5 text-xs text-[hsl(var(--muted-foreground))]">
                    还有 {detail.truncated_files} 个文件未显示
                  </p>
                ) : null}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

export function GitGraphSection({
  projectId,
  onRestore,
  restoreDisabledReason,
}: {
  projectId: string
  onRestore: (shortSha: string) => void
  restoreDisabledReason: string | null
}) {
  const [selectedSha, setSelectedSha] = useState<string | null>(null)
  const scrollRef = useRef<HTMLDivElement>(null)

  const logQuery = useInfiniteQuery({
    queryKey: ["agent-board", "git-log", projectId],
    queryFn: ({ pageParam }) => fetchGitLog(projectId, pageParam.cursor, pageParam.head),
    initialPageParam: { cursor: 0, head: null as string | null },
    getNextPageParam: (lastPage) =>
      lastPage.next_cursor === null
        ? undefined
        : { cursor: lastPage.next_cursor, head: lastPage.head },
  })

  const { commits, rows, maxLanes } = useMemo(() => {
    const seen = new Set<string>()
    const all: GitLogCommit[] = []
    for (const page of logQuery.data?.pages ?? []) {
      for (const commit of page.commits) {
        if (seen.has(commit.sha)) continue
        seen.add(commit.sha)
        all.push(commit)
      }
    }
    // 全量重算泳道：O(n) 纯计算，万级提交也远比渲染便宜
    const layout = layoutGraphRows(all)
    return { commits: all, rows: layout.rows, maxLanes: layout.maxLanes }
  }, [logQuery.data])

  const selectedCommit = selectedSha
    ? (commits.find((c) => c.sha === selectedSha) ?? null)
    : null

  const virtualizer = useVirtualizer({
    count: commits.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 12,
  })

  // 虚拟列表滚近底部时拉下一页（虚拟器与查询都是外部系统，effect 是标准集成方式）
  const virtualItems = virtualizer.getVirtualItems()
  const lastVisibleIndex = virtualItems[virtualItems.length - 1]?.index ?? 0
  useEffect(() => {
    if (
      commits.length > 0 &&
      lastVisibleIndex >= commits.length - PAGE_SIZE / 4 &&
      logQuery.hasNextPage &&
      !logQuery.isFetchingNextPage &&
      // 失败后停止自动翻页，改为用户手动重试，避免持续 500 时形成请求循环
      !logQuery.isError
    ) {
      void logQuery.fetchNextPage()
    }
  }, [commits.length, lastVisibleIndex, logQuery])

  if (logQuery.isLoading) {
    return (
      <div className="flex items-center gap-2 p-3.5 text-sm text-[hsl(var(--muted-foreground))]">
        <Loader2 size={14} className="animate-spin" />
        正在读取版本记录...
      </div>
    )
  }

  if (logQuery.isError && commits.length === 0) {
    return (
      <div className="grid justify-items-center gap-2 p-3.5 text-sm text-[hsl(var(--muted-foreground))]">
        <span>版本记录读取失败。</span>
        <button
          type="button"
          className="border border-[hsl(var(--border))] px-3 py-1 text-xs font-semibold hover:bg-[hsl(var(--muted))]"
          onClick={() => void logQuery.refetch()}
        >
          重试
        </button>
      </div>
    )
  }

  if (commits.length === 0) {
    return (
      <p className="p-3.5 text-center text-sm text-[hsl(var(--muted-foreground))]">
        还没有版本记录，提交后会显示在这里。
      </p>
    )
  }

  return (
    <div className="flex h-full min-h-0 overflow-hidden">
      {/* 左：提交图；右：点开节点后的详情 */}
      <div
        ref={scrollRef}
        className="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain"
      >
        <div className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
          {virtualItems.map((item) => {
            const commit = commits[item.index]
            const row = rows[item.index]
            if (!commit || !row) return null
            const isSelected = selectedSha === commit.sha
            return (
              <button
                key={commit.sha}
                type="button"
                className={`absolute left-0 flex w-full items-center gap-2 px-2 text-left text-xs ${
                  isSelected
                    ? "bg-[hsl(var(--primary))]/10"
                    : "hover:bg-[hsl(var(--muted))]"
                }`}
                style={{ top: item.start, height: ROW_HEIGHT }}
                title={`${commit.subject}\n${commit.author} · ${formatRelativeTime(commit.date)} · ${commit.sha.slice(0, 7)}`}
                onClick={() => setSelectedSha(isSelected ? null : commit.sha)}
              >
                <GraphRowSvg row={row} height={ROW_HEIGHT} width={maxLanes * LANE_WIDTH} />
                <span className="min-w-0 flex-1 truncate">{commit.subject}</span>
                {commit.refs.slice(0, 2).map((ref) => (
                  <span
                    key={ref}
                    className="max-w-28 shrink-0 truncate rounded-full border border-border bg-muted px-1.5 py-0.5 text-[10px] font-semibold text-foreground"
                    title={ref}
                  >
                    {ref}
                  </span>
                ))}
                <span className="max-w-20 shrink-0 truncate text-[hsl(var(--muted-foreground))]">
                  {commit.author}
                </span>
                <span className="w-16 shrink-0 text-right text-[hsl(var(--muted-foreground))]">
                  {formatRelativeTime(commit.date)}
                </span>
              </button>
            )
          })}
        </div>
        {logQuery.isFetchingNextPage ? (
          <div className="flex items-center justify-center gap-2 py-2 text-xs text-[hsl(var(--muted-foreground))]">
            <Loader2 size={12} className="animate-spin" /> 加载更多版本...
          </div>
        ) : null}
        {logQuery.isError && commits.length > 0 ? (
          <button
            type="button"
            className="mx-auto my-2 block border border-[hsl(var(--border))] px-3 py-1 text-xs font-semibold text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))]"
            onClick={() => void logQuery.fetchNextPage()}
          >
            加载更多失败，点击重试
          </button>
        ) : null}
      </div>

      {selectedCommit ? (
        <CommitDetail
          key={selectedCommit.sha}
          projectId={projectId}
          commit={selectedCommit}
          onClose={() => setSelectedSha(null)}
          onRestore={onRestore}
          restoreDisabledReason={restoreDisabledReason}
        />
      ) : null}
    </div>
  )
}
