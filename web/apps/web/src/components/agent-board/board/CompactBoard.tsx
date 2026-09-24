import { ArrowUpRight, Loader2, Maximize2, Plus } from "lucide-react"
import { useState } from "react"
import { useLocation } from "wouter"
import type { BoardTask, BoardTaskStatus } from "../api/types"
import {
  type BoardColumnWithItems,
  COMPACT_FILTER_IDLE_CLASS,
  COMPACT_FILTER_SELECTED_CLASS,
  displayTaskText,
  getProgressStatusPillStyle,
  getRuntimeLineClass,
  PROGRESS_STATUS_LABEL,
  PROGRESS_STATUS_PILL_CLASS,
  type TaskRuntimeSummary,
  taskAssigneeLabel,
  taskDisplayTitle,
} from "./board-model"
import { AssigneeAvatar, EmptyTaskGuidance } from "./board-ui"

/**
 * 右侧「任务进度」紧凑视图。默认只列当前对话衍生的任务，全貌从「全部任务」进项目看板；
 * mineOnly（「指派给我」）忽略对话作用域，列出全项目里指派给我的任务。
 */
export function CompactBoard({
  projectId,
  boardColumns,
  taskRuntimeByTaskId,
  currentSessionId,
  currentUserId,
  mineOnly,
  isConversationBoard,
  startingTaskId,
  onCreateTask,
  onCardClick,
  onStartTask,
}: {
  projectId: string
  boardColumns: BoardColumnWithItems[]
  taskRuntimeByTaskId: Record<number, TaskRuntimeSummary>
  currentSessionId: string | null
  currentUserId?: string
  mineOnly: boolean
  isConversationBoard: boolean
  startingTaskId: number | null
  onCreateTask: () => void
  onCardClick: (task: BoardTask) => void
  onStartTask: (task: BoardTask) => void
}) {
  const [, navigate] = useLocation()
  // 「任务进度」顶上那排状态徽标同时是筛选器：null = 全部。
  const [compactStatusFilter, setCompactStatusFilter] = useState<BoardTaskStatus | null>(null)
  const compactColumns = boardColumns.map((column) => ({
    ...column,
    items: mineOnly
      ? column.items.filter((item) => item.assignee_user_id === currentUserId)
      : // 对话自己的看板整块就属于这个对话，不再按来源会话过滤：任务派出去的
        // 任务，origin 是那个子任务会话而不是对话本身，按来源筛会把它藏起来，
        // 而容器又没有「全部任务」可去，用户就再也看不到那条嵌套任务了。
        isConversationBoard
        ? column.items
        : currentSessionId
          ? column.items.filter((item) => item.origin_session_id === currentSessionId)
          : column.items,
  }))
  const compactTasks = compactColumns
    .filter((column) => compactStatusFilter === null || column.key === compactStatusFilter)
    .flatMap((column) =>
      column.items.map((item) => ({
        item,
        runtime: taskRuntimeByTaskId[item.id] ?? null,
      })),
    )
  const compactTotal = compactColumns.reduce((sum, column) => sum + column.items.length, 0)

  return (
    <div className="agent-board-compact flex h-full min-h-0 flex-col bg-background">
      <div className="shrink-0 border-b border-border bg-card px-3 py-3">
        <div className="flex items-start justify-between gap-2">
          <div>
            <div className="text-sm font-semibold">{mineOnly ? "指派给我" : "任务进度"}</div>
            <div className="mt-0.5 text-[11px] text-muted-foreground">
              {mineOnly
                ? `指派给我 ${compactTotal} 个`
                : currentSessionId
                  ? `本对话衍生的 ${compactTotal} 个任务`
                  : `${compactTotal} 个任务`}
              {compactStatusFilter === null
                ? null
                : ` · 筛选出 ${compactTasks.length} 个`}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={onCreateTask}
              className="inline-flex shrink-0 items-center gap-1 rounded-[8px] border border-border px-2 py-1 text-[10.5px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              title="新建任务"
            >
              <Plus size={12} />
              新建任务
            </button>
          {/* 对话自己的看板没有「全部任务」可去：`/p/{id}` 是软件工厂的全屏页，
              不认这块看板，跳过去只会 404。这里本来就已经是它的全部任务。 */}
          {isConversationBoard ? null : (
            <button
              type="button"
              onClick={() => navigate(`/p/${projectId}/tasks`)}
              className="inline-flex shrink-0 items-center gap-1 rounded-[8px] border border-border px-2 py-1 text-[10.5px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              title="查看项目全部任务"
            >
              <Maximize2 size={12} />
              全部任务
            </button>
          )}
          </div>
        </div>
        <div className="mt-3 flex min-h-7 gap-1.5 overflow-x-auto pt-px pb-1">
          <button
            type="button"
            onClick={() => setCompactStatusFilter(null)}
            aria-pressed={compactStatusFilter === null}
            className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2.5 py-1 text-[10px] font-semibold transition-opacity ${PROGRESS_STATUS_PILL_CLASS.todo} ${compactStatusFilter === null ? COMPACT_FILTER_SELECTED_CLASS : COMPACT_FILTER_IDLE_CLASS}`}
          >
            <span>全部</span>
            <span>{compactTotal}</span>
          </button>
          {compactColumns.map((column) => {
            const selected = compactStatusFilter === column.key
            return (
              <button
                key={column.key}
                type="button"
                // 再点一次取消筛选，不用绕回「全部」。
                onClick={() => setCompactStatusFilter(selected ? null : column.key)}
                aria-pressed={selected}
                className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2.5 py-1 text-[10px] font-semibold transition-opacity ${PROGRESS_STATUS_PILL_CLASS[column.key]} ${selected ? COMPACT_FILTER_SELECTED_CLASS : COMPACT_FILTER_IDLE_CLASS}`}
                style={getProgressStatusPillStyle(column.key)}
              >
                <span>{column.title}</span>
                <span>{column.items.length}</span>
              </button>
            )
          })}
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-auto p-3">
        {compactTasks.length === 0 ? (
          compactStatusFilter === null ? (
            <EmptyTaskGuidance compact neutral={isConversationBoard} />
          ) : (
            // 筛出来是空的，不能拿"还没有任务"的引导糊弄——这里有任务，只是不在
            // 这个状态下。
            <div className="grid h-full place-items-center px-6 text-center text-[11px] text-muted-foreground">
              这个状态下没有任务
            </div>
          )
        ) : (
          <div className="space-y-2">
            {compactTasks.map(({ item, runtime }) => (
              <div
                key={item.id}
                className="rounded-[8px] border border-border bg-card"
              >
                <button
                  type="button"
                  className="block w-full rounded-t-lg p-3 text-left transition-colors hover:bg-muted/35"
                  onClick={() => onCardClick(item)}
                >
                  <div className="flex items-start gap-2">
                    <span className="shrink-0 rounded-[8px] bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                      #{item.id}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="line-clamp-2 text-[12.5px] font-semibold leading-5 text-foreground">
                        {taskDisplayTitle(item)}
                      </div>
                      {item.description ? (
                        <div className="mt-2 line-clamp-2 text-[11px] leading-5 text-muted-foreground">
                          {displayTaskText(item.description)}
                        </div>
                      ) : null}
                    </div>
                    <span
                      className={`shrink-0 rounded-full px-2 py-1 text-[10px] font-semibold ${PROGRESS_STATUS_PILL_CLASS[item.status]}`}
                      style={getProgressStatusPillStyle(item.status)}
                    >
                      {PROGRESS_STATUS_LABEL[item.status]}
                    </span>
                  </div>
                  <div className="mt-3 flex flex-wrap items-center gap-2">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <AssigneeAvatar name={taskAssigneeLabel(item, isConversationBoard) || "未"} type={item.assignee_type} />
                      <span className="max-w-[120px] truncate text-[11px] text-muted-foreground">
                        {taskAssigneeLabel(item, isConversationBoard) || "未分配"}
                      </span>
                    </div>
                    {runtime ? (
                      <span className={`inline-flex min-w-0 max-w-full items-center gap-1 rounded-[8px] border px-2 py-1 text-[10px] ${getRuntimeLineClass(runtime.kind)}`}>
                        {runtime.kind === "running" ? <Loader2 size={12} className="animate-spin" /> : null}
                        <span className="truncate">{displayTaskText(runtime.text)}</span>
                      </span>
                    ) : item.session_id ? (
                      <span className="inline-flex items-center gap-1 rounded border border-border px-1.5 py-1 text-[10px] text-muted-foreground">
                        <ArrowUpRight size={12} />
                        会话
                      </span>
                    ) : (
                      <span className="text-[10px] text-muted-foreground">
                        {item.assignee_type === "agent" ? "准备中" : "待发起"}
                      </span>
                    )}
                  </div>
                </button>
                {item.assignee_type === "user" &&
                item.assignee_user_id === currentUserId &&
                !item.session_id &&
                item.status === "todo" ? (
                  <div className="flex justify-end border-t border-border px-3 py-2">
                    <button
                      type="button"
                      disabled={startingTaskId != null}
                      onClick={() => onStartTask(item)}
                      className="inline-flex items-center gap-1 rounded-[6px] border border-border bg-muted px-2.5 py-1 text-[11px] font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50"
                      title="这个任务指派给了你，点击发起会话开始处理"
                    >
                      {startingTaskId === item.id ? (
                        <Loader2 size={12} className="animate-spin" />
                      ) : (
                        <ArrowUpRight size={12} />
                      )}
                      <span>{startingTaskId === item.id ? "启动中" : "开始"}</span>
                    </button>
                  </div>
                ) : null}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
