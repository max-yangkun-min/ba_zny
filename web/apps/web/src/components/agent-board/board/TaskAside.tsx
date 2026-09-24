import { Popover, PopoverContent, PopoverTrigger } from "@blade-hq/ui/composites/popover"
import {
  displayTaskText,
  formatRelativeTime,
  getRuntimeLineClass,
  PROGRESS_STATUS_DISPLAY,
  PROGRESS_STATUS_LABEL,
} from "./board-model"
import { AssigneeAvatar, StatusFlowIcon } from "./board-ui"
import type { TaskDialogController } from "./use-task-dialog"

/** 任务弹窗右栏：状态、负责人选择、标签与执行信息。 */
export function TaskAside({
  dialog,
  isConversationBoard,
}: {
  dialog: TaskDialogController
  isConversationBoard: boolean
}) {
  const {
    dialogState,
    displayStatus,
    assigneeMenuOpen,
    setAssigneeMenuOpen,
    activeAgentTaskLocked,
    assigneeError,
    activeAssigneeName,
    assigneeType,
    assigneeOptions,
    selectHumanAssignee,
    selectAgentAssignee,
    activeTaskCurrent,
    activeScopeLabel,
    activeRuntime,
  } = dialog
  if (!dialogState) return null

  return (
    <aside className="agent-board-task-aside flex w-[296px] shrink-0 flex-col gap-5 overflow-y-auto border-l border-border bg-card px-5 py-6">
      <div>
        <div className="mb-2 text-[10.5px] font-semibold uppercase tracking-[0.06em] text-muted-foreground">状态</div>
        {dialogState.mode === "create" ? (
          <div className="flex h-10 w-full items-center gap-2 rounded-[8px] border border-border bg-card px-3 text-sm text-foreground">
            <StatusFlowIcon status="todo" size={16} />
            <span>{PROGRESS_STATUS_LABEL.todo}</span>
          </div>
        ) : (
          <div className="flex h-10 w-full items-center gap-2 rounded-[8px] border border-border bg-card px-3 text-sm text-foreground">
            <StatusFlowIcon status={displayStatus} size={16} />
            <span>{PROGRESS_STATUS_LABEL[displayStatus]}</span>
          </div>
        )}
      </div>

      <div>
        <div className="mb-2 text-[10.5px] font-semibold uppercase tracking-[0.06em] text-muted-foreground">负责人</div>
        <Popover open={assigneeMenuOpen} onOpenChange={setAssigneeMenuOpen}>
          <PopoverTrigger asChild>
            <button
              type="button"
              disabled={activeAgentTaskLocked}
              className={`flex h-[62px] w-full items-center gap-3 rounded-[8px] border bg-muted px-3 text-left disabled:cursor-not-allowed disabled:opacity-65 ${assigneeError ? "border-primary ring-1 ring-primary ring-offset-1 ring-offset-card" : "border-border"}`}
            >
              <AssigneeAvatar name={activeAssigneeName} type={assigneeType} />
              <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">{activeAssigneeName}</span>
              {assigneeType === "agent" ? (
                <span className="rounded-[8px] border border-border bg-card px-1.5 py-0.5 text-[10px] font-semibold text-foreground">
                  自动执行
                </span>
              ) : null}
            </button>
          </PopoverTrigger>
          <PopoverContent align="start" className="max-h-[320px] w-64 overflow-y-auto p-1">
            {isConversationBoard ? null : (
              <div className="px-2 py-1 text-[10px] text-muted-foreground">成员</div>
            )}
            {(isConversationBoard ? [] : assigneeOptions)
              .filter((item) => item.type === "user")
              .map((option) => (
                <button
                  key={option.id}
                  type="button"
                  className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs hover:bg-muted"
                  onClick={() => selectHumanAssignee(option)}
                >
                  <AssigneeAvatar name={option.label || option.name} type={option.type} />
                  <span>{option.label || option.name}</span>
                </button>
              ))}
            <div className="mt-1 px-2 py-1 text-[10px] text-muted-foreground">智能体</div>
            {assigneeOptions
              .filter((item) => item.type === "agent")
              .map((option) => (
                <button
                  key={option.id}
                  type="button"
                  className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs hover:bg-muted"
                  onClick={() => selectAgentAssignee(option)}
                >
                  <AssigneeAvatar name={option.name} type={option.type} />
                  <span>{option.name}</span>
                </button>
              ))}
          </PopoverContent>
        </Popover>
      </div>

      {activeTaskCurrent ? (
        <div>
          <div className="mb-2 text-[10.5px] font-semibold uppercase tracking-[0.06em] text-muted-foreground">标签</div>
          <div className="flex flex-wrap gap-2">
            <span className="inline-flex items-center gap-1.5 rounded-[8px] border border-border bg-card px-2 py-1 text-[11px] text-muted-foreground">
              <span className="h-2 w-2 rounded-[6px] bg-primary" />
              范围 <b className="font-medium text-foreground">{activeScopeLabel}</b>
            </span>
            <span className="inline-flex items-center gap-1.5 rounded-[8px] border border-border bg-card px-2 py-1 text-[11px] text-muted-foreground">
              <span className="h-2 w-2 rounded-[6px] bg-[hsl(var(--swf-warning))]" />
              进度 <b className="font-medium text-foreground">{PROGRESS_STATUS_DISPLAY[activeTaskCurrent.status]}</b>
            </span>
            <span className="inline-flex items-center gap-1.5 rounded-[8px] border border-border bg-card px-2 py-1 text-[11px] text-muted-foreground">
              <span className="h-2 w-2 rounded-[6px] bg-primary" />
              负责人 <b className="font-medium text-foreground">{activeAssigneeName}</b>
            </span>
          </div>
        </div>
      ) : null}

      <div className="border-t border-border pt-5">
        <div className="grid gap-3 text-xs">
          <div className="flex items-center justify-between gap-4">
            <span className="text-muted-foreground">执行会话</span>
            <span className="truncate font-mono text-foreground">{activeTaskCurrent?.session_id ? `...${activeTaskCurrent.session_id.slice(-9)}` : "尚未创建"}</span>
          </div>
          <div className="flex items-center justify-between gap-4">
            <span className="text-muted-foreground">创建</span>
            <span className="text-foreground">{activeTaskCurrent?.created_at ? formatRelativeTime(activeTaskCurrent.created_at) : "现在"}</span>
          </div>
          {activeRuntime ? (
            <div className={`rounded-[8px] border px-3 py-2 text-[11px] ${getRuntimeLineClass(activeRuntime.kind)}`}>
              {displayTaskText(activeRuntime.text)}
            </div>
          ) : null}
        </div>
      </div>
    </aside>
  )
}
