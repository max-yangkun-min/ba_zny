// 版本记录（提交历史 GRAPH）：分页加载 + 虚拟列表，滚到哪渲染到哪。
// 点击版本懒加载文件清单，再点文件懒加载单文件 diff；恢复版本走会话指令预填。

import { apiFetchResponse } from "@/agent"
import { setPanelResizeDragging } from "@/components/layout/ResizeHandle"
import { useInfiniteQuery, useQuery } from "@tanstack/react-query"
import { useVirtualizer } from "@tanstack/react-virtual"
import { ArrowLeft, Loader2, Undo2, X } from "lucide-react"
import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react"
import { DiffView } from "./DiffView"
import { layoutGraphRows, type GraphRowLayout } from "./lanes"
import {
  WorkingTreeDetail,
  formatChangeCount,
  type GitWorkingChange,
} from "./WorkingTreeDetail"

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

// 右侧详情宽度（百分比）：可拖，记在本地。
// 上下限互为补数，两侧能缩到的最小宽度因此一致（都是 25%），谁也不会比对方更窄。
const DETAIL_WIDTH_KEY = "factory-git-detail-width"
const DETAIL_WIDTH_DEFAULT = 46
const DETAIL_WIDTH_MIN = 25
const DETAIL_WIDTH_MAX = 75
// 百分比会随外层面板一起缩水，所以再压一道像素下限：外层变窄时两侧都停在这个
// 宽度上，由容器出横向滚动条，而不是把两栏一起挤没。25% 在常见面板宽度下正好
// 落在这个量级，所以拖拽手感不变。
const COLUMN_MIN_PX = 280

function clampDetailWidth(value: number) {
  return Math.min(DETAIL_WIDTH_MAX, Math.max(DETAIL_WIDTH_MIN, value))
}

// localStorage 在隐私模式和受限 iframe 里会直接抛 SecurityError；它只是记住一个
// 宽度偏好，任何失败都退回默认值，不能连累整个面板渲染
function readDetailWidth() {
  try {
    const stored = Number(localStorage.getItem(DETAIL_WIDTH_KEY))
    return Number.isFinite(stored) && stored > 0
      ? clampDetailWidth(stored)
      : DETAIL_WIDTH_DEFAULT
  } catch {
    return DETAIL_WIDTH_DEFAULT
  }
}

function writeDetailWidth(value: number) {
  try {
    localStorage.setItem(DETAIL_WIDTH_KEY, String(Math.round(value)))
  } catch {
    // 存不下就只在本次会话生效
  }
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

/** 未提交变更的虚节点：空心圆 + 虚线连到下面的 HEAD，表示"还没落成版本"。 */
function WorkingNodeSvg({
  lane,
  height,
  width,
}: {
  lane: number
  height: number
  width: number
}) {
  const mid = height / 2
  const x = lane * LANE_WIDTH + LANE_WIDTH / 2
  return (
    <svg width={width} height={height} className="shrink-0" role="presentation" aria-hidden>
      <line
        x1={x}
        y1={mid}
        x2={x}
        y2={height}
        stroke={laneColor(lane)}
        strokeWidth={1.5}
        strokeDasharray="3 2"
      />
      <circle
        cx={x}
        cy={mid}
        r={4}
        fill="hsl(var(--card))"
        stroke={laneColor(lane)}
        strokeWidth={1.5}
        strokeDasharray="2 1.5"
      />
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
              <Undo2 size={14} />
              恢复到这个版本
            </button>
            {detailQuery.isLoading ? (
              <div className="flex items-center gap-2 text-xs text-[hsl(var(--muted-foreground))]">
                <Loader2 size={12} className="animate-spin" /> 正在读取改动的文件...
              </div>
            ) : detailQuery.isError || !detail ? (
              <p className="text-xs text-[hsl(var(--swf-danger))]">改动的文件读取失败</p>
            ) : (
              <div className="grid min-w-0 gap-1">
                {detail.files.map((file) => (
                  <button
                    key={file.path}
                    type="button"
                    className="flex min-w-0 items-center justify-between gap-2 border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-2.5 py-1.5 text-left font-mono text-xs hover:bg-[hsl(var(--muted))]"
                    onClick={() => setSelectedFile({ path: file.path, binary: file.binary })}
                  >
                    <span className="path-ellipsis-start" title={file.path}>
                      <span dir="ltr">{file.path}</span>
                    </span>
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
  changes,
  changeTotal,
  onRefresh,
  onRestore,
  restoreDisabledReason,
}: {
  projectId: string
  /** 未提交的变更；非空时图顶多出一个虚节点。服务端会截断，总数看 changeTotal */
  changes: GitWorkingChange[]
  /** 服务端截断前的变更总数 */
  changeTotal?: number
  /** 提交/暂存后刷新 status 与版本记录 */
  onRefresh: () => void
  onRestore: (shortSha: string) => void
  restoreDisabledReason: string | null
}) {
  const [selectedSha, setSelectedSha] = useState<string | null>(null)
  const [workingSelected, setWorkingSelected] = useState(false)
  const scrollRef = useRef<HTMLDivElement>(null)
  const splitRef = useRef<HTMLDivElement>(null)
  const [detailWidth, setDetailWidth] = useState(readDetailWidth)
  const [resizing, setResizing] = useState(false)

  // 拖分隔条改右侧详情宽度。监听挂在 window 上，指针滑出面板甚至滑出窗口都不丢事件
  // ——正因如此不需要 setPointerCapture，它在这里是纯多余，还会在抛异常时让监听器挂不上。
  // 拖拽期间挂在 window 上的监听器；卸载或被取消时必须解绑，否则两栏会永远
  // 停在 pointer-events-none，监听器还一直持有已卸载的组件
  const stopResizeRef = useRef<(() => void) | null>(null)
  useEffect(() => () => stopResizeRef.current?.(), [])

  const startResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    const container = splitRef.current
    if (!container) return
    // 不 preventDefault 的话浏览器会把这次按住拖动当成划选文字，
    // 两侧的标题和提交说明会一路被刷成选中态
    event.preventDefault()
    setResizing(true)
    // 手写把手不经过 ResizeHandle.tsx，要自己成对调用，接入全站拖拽遮罩（app.css）。
    setPanelResizeDragging(true)
    const onMove = (moveEvent: PointerEvent) => {
      const rect = container.getBoundingClientRect()
      if (rect.width <= 0) return
      const next = ((rect.right - moveEvent.clientX) / rect.width) * 100
      setDetailWidth(clampDetailWidth(next))
    }
    const stop = () => {
      window.removeEventListener("pointermove", onMove)
      window.removeEventListener("pointerup", onUp)
      // 触屏/触控笔被系统手势打断时只发 pointercancel，收不到 pointerup
      window.removeEventListener("pointercancel", stop)
      stopResizeRef.current = null
      setResizing(false)
      setPanelResizeDragging(false)
    }
    const onUp = (upEvent: PointerEvent) => {
      const rect = container.getBoundingClientRect()
      stop()
      if (rect.width > 0) {
        writeDetailWidth(clampDetailWidth(((rect.right - upEvent.clientX) / rect.width) * 100))
      }
    }
    stopResizeRef.current = stop
    window.addEventListener("pointermove", onMove)
    window.addEventListener("pointerup", onUp)
    window.addEventListener("pointercancel", stop)
  }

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

  const hasWorking = changes.length > 0
  // 两个选中状态由各自的 setter 互斥维护（点一个就清另一个），这里不再重复判断
  const selectedCommit = selectedSha
    ? (commits.find((c) => c.sha === selectedSha) ?? null)
    : null

  // 提交是高频动作：有未提交变更时默认展开虚节点，别让人多点一次。
  // 变更清空（刚提交完）后自动收起，避免右侧留一张空面板。
  useEffect(() => {
    setWorkingSelected(hasWorking)
    if (hasWorking) setSelectedSha(null)
  }, [hasWorking])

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

  if (logQuery.isError && commits.length === 0 && !hasWorking) {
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

  if (commits.length === 0 && !hasWorking) {
    return (
      <p className="p-3.5 text-center text-sm text-[hsl(var(--muted-foreground))]">
        还没有版本记录，提交后会显示在这里。
      </p>
    )
  }

  const graphWidth = Math.max(1, maxLanes) * LANE_WIDTH

  return (
    <div
      ref={splitRef}
      className={`factory-git-panel flex h-full min-h-0 overflow-x-auto overflow-y-hidden ${
        resizing ? "cursor-col-resize select-none" : ""
      }`}
    >
      {/* 左：提交图（顶上是未提交变更的虚节点）；右：点开节点后的详情 */}
      <div
        className={`factory-git-changes flex min-h-0 flex-1 flex-col ${
          resizing ? "pointer-events-none" : ""
        }`}
        style={{ minWidth: COLUMN_MIN_PX }}
      >
        {hasWorking ? (
          <button
            type="button"
            className={`flex w-full shrink-0 items-center gap-2 border-b border-dashed border-[hsl(var(--border))] px-2 text-left text-xs ${
              workingSelected ? "bg-[hsl(var(--primary))]/10" : "hover:bg-[hsl(var(--muted))]"
            }`}
            style={{ height: ROW_HEIGHT }}
            title="未提交的变更"
            onClick={() => {
              // 必须一并清掉提交选中：否则收起虚节点时旧的提交详情会突然冒出来
              setSelectedSha(null)
              setWorkingSelected(!workingSelected)
            }}
          >
            <WorkingNodeSvg
              lane={rows[0]?.lane ?? 0}
              height={ROW_HEIGHT}
              width={graphWidth}
            />
            <span className="min-w-0 flex-1 truncate font-semibold">未提交的变更</span>
            <span className="shrink-0 border border-[hsl(var(--swf-warning)/0.3)] bg-[hsl(var(--swf-warning-soft))] px-1.5 py-0.5 text-[10px] font-semibold text-[hsl(var(--swf-warning))]">
              {formatChangeCount(changes.length, changeTotal)}
            </span>
          </button>
        ) : null}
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
                onClick={() => {
                  setWorkingSelected(false)
                  setSelectedSha(isSelected ? null : commit.sha)
                }}
              >
                <GraphRowSvg row={row} height={ROW_HEIGHT} width={graphWidth} />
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
        {commits.length === 0 ? (
          <p className="p-3.5 text-center text-sm text-[hsl(var(--muted-foreground))]">
            还没有版本记录，提交后会显示在这里。
          </p>
        ) : null}
        </div>
      </div>

      {workingSelected || selectedCommit ? (
        <>
          <div
            className="factory-git-resizer resize-line cursor-col-resize"
            data-active={resizing ? "true" : undefined}
            role="presentation"
            onPointerDown={startResize}
          />
          <div
            className={`factory-git-detail flex min-h-0 shrink-0 flex-col ${
              resizing ? "pointer-events-none" : ""
            }`}
            style={{ width: `${detailWidth}%`, minWidth: COLUMN_MIN_PX }}
          >
            {workingSelected ? (
              <WorkingTreeDetail
                projectId={projectId}
                changes={changes}
                changeTotal={changeTotal}
                onClose={() => setWorkingSelected(false)}
                onRefresh={onRefresh}
              />
            ) : selectedCommit ? (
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
        </>
      ) : null}
    </div>
  )
}
