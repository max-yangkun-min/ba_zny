import { Loader2 } from "lucide-react"
import type { BoardTask } from "../api/types"
import {
  type BoardColumnWithItems,
  displayTaskText,
  getProgressStatusPillStyle,
  getRuntimeLineClass,
  getTaskConversationUrl,
  PROGRESS_STATUS_LABEL,
  PROGRESS_STATUS_PILL_CLASS,
  type TaskRuntimeSummary,
  taskAssigneeLabel,
  taskChanges,
  taskDisplayTitle,
} from "./board-model"
import { AssigneeAvatar, StatusFlowIcon } from "./board-ui"

export function BoardList({
  projectId,
  boardColumns,
  filteredTasks,
  listChronological,
  taskRuntimeByTaskId,
  isConversationBoard,
  onCardClick,
}: {
  projectId: string
  boardColumns: BoardColumnWithItems[]
  filteredTasks: BoardTask[]
  listChronological: boolean
  taskRuntimeByTaskId: Record<number, TaskRuntimeSummary>
  isConversationBoard: boolean
  onCardClick: (task: BoardTask) => void
}) {
  const rows = listChronological
    ? [...filteredTasks].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
    : boardColumns.flatMap((column) => column.items)

  return (
    <div className="min-h-0 flex-1 overflow-auto">
      <div className="border-b border-border bg-card px-5 py-4">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex items-baseline gap-2">
            <h2 className="text-[18px] font-semibold tracking-normal text-foreground">
              任务进度
            </h2>
            <p className="text-xs text-muted-foreground">
              {filteredTasks.length} 个任务
            </p>
          </div>
          <div className="flex flex-wrap justify-end gap-1.5">
            {boardColumns.map((column) => (
              <span
                key={column.key}
                className={`inline-flex items-center gap-1.5 rounded-[8px] px-2.5 py-1 text-[11px] font-semibold ${PROGRESS_STATUS_PILL_CLASS[column.key]}`}
                style={getProgressStatusPillStyle(column.key)}
              >
                <StatusFlowIcon status={column.key} size={12} />
                <span>{column.title}</span>
                <span>{column.items.length}</span>
              </span>
            ))}
          </div>
        </div>
      </div>
      <table className="w-full min-w-[900px] border-separate border-spacing-0 text-left text-xs">
        <thead className="sticky top-0 z-10 bg-card text-[10.5px] font-semibold uppercase tracking-[0.04em] text-muted-foreground">
          <tr>
            <th className="border-b border-border px-5 py-3">任务</th>
            <th className="w-28 border-b border-border px-3 py-3">状态</th>
            <th className="w-36 border-b border-border px-3 py-3">分配给</th>
            <th className="w-48 border-b border-border px-3 py-3 text-right">进展</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((item) => {
            const runtime = taskRuntimeByTaskId[item.id] ?? null
            const changes = taskChanges(item)
            const conversationUrl = item.status === "ended" ? getTaskConversationUrl(item, projectId, isConversationBoard) : null
            return (
              <tr key={item.id} className="bg-card hover:bg-muted/45">
                <td className="border-b border-border px-5 py-3.5 align-top">
                  <button type="button" className="w-full text-left" onClick={() => onCardClick(item)}>
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[10.5px] text-muted-foreground">
                        #{item.id}
                      </span>
                      <span className="truncate text-[13px] font-medium text-foreground">{taskDisplayTitle(item)}</span>
                    </div>
                    {item.description ? (
                      <div className="mt-1 line-clamp-1 text-[11.5px] text-muted-foreground">
                        {displayTaskText(item.description)}
                      </div>
                    ) : null}
                  </button>
                </td>
                <td className="border-b border-border px-3 py-3.5 align-top">
                  <span
                    className={`inline-flex items-center gap-1.5 rounded-[8px] px-2 py-1 text-[11px] font-medium ${PROGRESS_STATUS_PILL_CLASS[item.status]}`}
                    style={getProgressStatusPillStyle(item.status)}
                  >
                    <StatusFlowIcon status={item.status} size={12} />
                    {PROGRESS_STATUS_LABEL[item.status]}
                  </span>
                </td>
                <td className="border-b border-border px-3 py-3.5 align-top">
                  <div className="flex min-w-0 items-center gap-2">
                    <AssigneeAvatar name={taskAssigneeLabel(item, isConversationBoard) || "未"} type={item.assignee_type} />
                    <span className="truncate text-[12px] text-muted-foreground">
                      {taskAssigneeLabel(item, isConversationBoard) || "未分配"}
                    </span>
                  </div>
                </td>
                <td className="border-b border-border px-3 py-3.5 align-top">
                  <div className="flex justify-end gap-1.5">
                    {runtime ? (
                      <span className={`inline-flex max-w-full items-center gap-1 rounded-[8px] border px-2 py-1 text-[11px] ${getRuntimeLineClass(runtime.kind)}`}>
                        {runtime.kind === "running" ? <Loader2 size={12} className="animate-spin" /> : null}
                        <span className="truncate">{displayTaskText(runtime.text)}</span>
                      </span>
                    ) : (
                      <span className="text-[11px] text-muted-foreground">
                        —
                      </span>
                    )}
                  </div>
                  {changes.summary && <div className="mt-1 text-right text-[11px] text-muted-foreground">{changes.summary}</div>}
                  {conversationUrl && (
                    <a href={conversationUrl} target="_blank" rel="noreferrer" className="mt-1 block text-right text-[11px] text-primary hover:underline">
                      查看完整执行过程
                    </a>
                  )}
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}
