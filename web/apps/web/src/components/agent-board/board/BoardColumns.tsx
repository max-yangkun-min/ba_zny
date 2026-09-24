import { ArrowUpRight, Loader2, Plus } from "lucide-react"
import { useRef, useState } from "react"
import type { BoardTask, BoardTaskStatus } from "../api/types"
import {
  type BoardColumnWithItems,
  CARD_BORDER_CLASS,
  canCurrentUserStartTask,
  displayTaskText,
  getRuntimeLineClass,
  getTaskConversationUrl,
  PROGRESS_COLUMN_BG_CLASS,
  type TaskRuntimeSummary,
  taskAssigneeLabel,
  taskDisplayTitle,
} from "./board-model"
import { AssigneeAvatar, EmptyBoardGuidance, EmptyColumnPlaceholder, StatusFlowIcon } from "./board-ui"

/** 全屏看板的泳道视图：人工任务可拖到别的列改状态，智能体任务由智能体推进、不能拖。 */
export function BoardColumns({
  projectId,
  tasks,
  boardColumns,
  taskRuntimeByTaskId,
  isConversationBoard,
  currentUserId,
  startingTaskId,
  onCreateTask,
  onCardClick,
  onStartTask,
  onMoveTask,
}: {
  projectId: string
  tasks: BoardTask[]
  boardColumns: BoardColumnWithItems[]
  taskRuntimeByTaskId: Record<number, TaskRuntimeSummary>
  isConversationBoard: boolean
  currentUserId?: string
  startingTaskId: number | null
  onCreateTask: (status: BoardTaskStatus) => void
  onCardClick: (task: BoardTask) => void
  onStartTask: (task: BoardTask) => void
  onMoveTask: (taskId: number, status: BoardTaskStatus) => void
}) {
  const dragTaskIdRef = useRef<number | null>(null)
  const [dragOverColumnKey, setDragOverColumnKey] = useState<string | null>(null)
  const hasVisibleBoardTask = boardColumns.some((column) => column.items.length > 0)

  const dragProps = (item: BoardTask) => ({
    draggable: item.assignee_type === "user",
    onDragStart: () => {
      if (item.assignee_type === "user") dragTaskIdRef.current = item.id
    },
    onDragEnd: () => {
      dragTaskIdRef.current = null
      setDragOverColumnKey(null)
    },
  })

  return (
    <div className="min-h-0 flex-1 overflow-x-auto overflow-y-hidden">
      <div
        className="relative grid h-full min-w-[1220px]"
        style={{ gridTemplateColumns: `repeat(${Math.max(boardColumns.length, 1)}, minmax(0, 1fr))` }}
      >
        {!hasVisibleBoardTask ? <EmptyBoardGuidance /> : null}
    {boardColumns.map((column) => (
      <section
        key={column.key}
        className={`flex h-full min-w-0 flex-col overflow-hidden border-r border-border last:border-r-0 transition-shadow ${PROGRESS_COLUMN_BG_CLASS[column.key]} ${dragOverColumnKey === column.key ? "ring-2 ring-primary" : ""}`}
        onDragOver={(e) => {
          e.preventDefault()
          if (dragOverColumnKey !== column.key) setDragOverColumnKey(column.key)
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node)) {
            setDragOverColumnKey(null)
          }
        }}
        onDrop={(e) => {
          e.preventDefault()
          setDragOverColumnKey(null)
          const taskId = dragTaskIdRef.current
          dragTaskIdRef.current = null
          if (taskId == null) return
          const targetStatus = column.createStatus ?? column.statuses[0]
          if (!targetStatus) return
          const task = tasks.find((t) => t.id === taskId)
          if (task?.assignee_type === "agent") return
          if (task && column.statuses.includes(task.status)) return
          onMoveTask(taskId, targetStatus)
        }}
      >
        <div className="flex items-center gap-2 px-3.5 pb-2.5 pt-3.5">
          <StatusFlowIcon status={column.key} />
          <strong className="text-[12.5px] font-semibold">{column.title}</strong>
          <span className="text-[11px] text-muted-foreground">{column.items.length}</span>
          {column.createStatus ? (
            <button
              type="button"
              className="ml-auto grid h-6 w-6 place-items-center rounded-[8px] text-muted-foreground transition hover:bg-muted hover:text-foreground"
              onClick={() => {
                if (column.createStatus) onCreateTask(column.createStatus)
              }}
              title="创建任务"
            >
              <Plus size={16} />
            </button>
          ) : (
            <span className="ml-auto h-6 w-6" />
          )}
        </div>
        <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-2.5 pb-3">
          {column.items.map((item) => {
            if (column.key === "archive") {
              return (
                <div
                  key={item.id}
                  {...dragProps(item)}
                  className="flex w-full cursor-grab items-center gap-2 rounded-[8px] border border-border bg-card px-2.5 py-1.5 text-xs active:cursor-grabbing"
                >
                  <span className="shrink-0 font-mono text-[10.5px] text-muted-foreground">#{item.id}</span>
                  <span className="min-w-0 flex-1 truncate text-[12px] text-muted-foreground">{taskDisplayTitle(item)}</span>
                </div>
              )
            }
            const runtime = taskRuntimeByTaskId[item.id] ?? null
            return (
              <div
                key={item.id}
                {...dragProps(item)}
                className={`group w-full cursor-grab rounded-[8px] border bg-card px-3 py-3 text-left text-xs transition hover: active:cursor-grabbing ${CARD_BORDER_CLASS[item.status]}`}
              >
                <div className="flex items-start gap-2">
                  <button
                    type="button"
                    className="min-w-0 flex-1 text-left text-[13px] leading-snug text-foreground hover:text-primary"
                    onClick={() => onCardClick(item)}
                  >
                    {taskDisplayTitle(item)}
                  </button>
                  <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[10.5px] text-muted-foreground">
                    #{item.id}
                  </span>
                </div>
                <div className="mt-2.5 flex items-center gap-1.5">
                  <AssigneeAvatar name={taskAssigneeLabel(item, isConversationBoard) || "未"} type={item.assignee_type} />
                  <span className="min-w-0 truncate text-[11.5px] text-muted-foreground">
                    {taskAssigneeLabel(item, isConversationBoard) || "未分配"}
                  </span>
                </div>
                {runtime ? (
                  <div
                    className={`mt-2.5 flex items-center gap-1.5 rounded-[6px] border px-2 py-1.5 text-[11px] ${getRuntimeLineClass(runtime.kind)}`}
                  >
                    {runtime.kind === "running" ? <Loader2 size={12} className="animate-spin" /> : null}
                    <span className="truncate">{displayTaskText(runtime.text)}</span>
                  </div>
                ) : item.assignee_type === "agent" ? (
                  <div className="mt-2.5 rounded-[6px] border border-border bg-muted px-2 py-1.5 text-[11px] text-foreground">
                    分配给智能体后自动开始
                  </div>
                ) : null}
                <div className="mt-2.5 flex items-center justify-between gap-2">
                  <span className="truncate font-mono text-[10px] text-muted-foreground">
                    {item.session_id || (item.assignee_type === "agent" ? "智能体任务准备中" : "待人工处理")}
                  </span>
                  {item.session_id ? (
                    <a
                      href={getTaskConversationUrl(item, projectId, isConversationBoard) ?? undefined}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex shrink-0 items-center gap-1 rounded-[6px] border border-border px-2 py-1 text-[10.5px] text-muted-foreground hover:bg-muted"
                      onClick={(event) => event.stopPropagation()}
                      title="这是任务卡片上的后台对话，会在对话页中展示"
                    >
                      <ArrowUpRight size={10} />
                      <span>卡片后台对话</span>
                    </a>
                  ) : startingTaskId === item.id ? (
                    <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
                      <Loader2 size={12} className="animate-spin" />
                      <span>启动中</span>
                    </span>
                  ) : canCurrentUserStartTask(item, currentUserId) ? (
                    <button
                      type="button"
                      disabled={startingTaskId != null}
                      onClick={(event) => {
                        event.stopPropagation()
                        onStartTask(item)
                      }}
                      className="inline-flex shrink-0 items-center gap-1 rounded-[6px] border border-border bg-muted px-2 py-1 text-[10.5px] font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50"
                      title="这个任务指派给了你，点击发起会话开始处理"
                    >
                      <ArrowUpRight size={10} />
                      <span>开始</span>
                    </button>
                  ) : (
                    <span />
                  )}
                </div>
              </div>
            )
          })}
          {column.items.length === 0 ? (
            hasVisibleBoardTask ? <EmptyColumnPlaceholder /> : null
          ) : null}
        </div>
      </section>
    ))}
      </div>
    </div>
  )
}
