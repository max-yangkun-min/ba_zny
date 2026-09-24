import { MarkdownContent } from "@/agent"
import { ArrowUpRight, ChevronDown, Loader2, Send } from "lucide-react"
import {
  displayTaskText,
  formatRelativeTime,
  formatTaskClock,
  getProgressStatusPillStyle,
  PROGRESS_STATUS_DISPLAY,
  PROGRESS_STATUS_LABEL,
  PROGRESS_STATUS_PILL_CLASS,
} from "./board-model"
import { AssigneeAvatar, StatusFlowIcon } from "./board-ui"
import type { TaskDialogController } from "./use-task-dialog"

/** 任务弹窗左栏：状态、标题与描述、对话与活动，编辑态底部是评审意见输入。 */
export function TaskActivity({ dialog }: { dialog: TaskDialogController }) {
  const {
    dialogState,
    activeStatus,
    activeTaskIsRunning,
    titleInput,
    setTitleInput,
    titleError,
    setTitleError,
    descriptionInput,
    setDescriptionInput,
    activeTaskCurrent,
    activeAssigneeName,
    activeUserEvents,
    activeTaskReportText,
    activeTaskTextOutputs,
    activeProcessEvents,
    activeTaskCompletionEvent,
    activeRuntime,
    activeTaskConversationUrl,
    dismissDialogForConversation,
    activeTaskEvents,
    commentInput,
    setCommentInput,
    isCommentPending,
    handleAddComment,
  } = dialog
  if (!dialogState) return null

  return (
    <div className="flex min-w-0 flex-1 flex-col">
      <div className="agent-board-task-main min-h-0 flex-1 overflow-y-auto px-8 py-7">
        <div className="flex items-center gap-2">
          <span
            className={`inline-flex items-center gap-1.5 rounded-[8px] px-2 py-1 text-xs font-medium ${PROGRESS_STATUS_PILL_CLASS[activeStatus]}`}
            style={getProgressStatusPillStyle(activeStatus)}
          >
            <StatusFlowIcon status={activeStatus} size={14} />
            {PROGRESS_STATUS_LABEL[activeStatus]}
          </span>
          {activeTaskIsRunning ? (
            <span className="rounded-[8px] border border-border bg-muted px-2 py-1 text-[11px] font-medium text-foreground">
              智能体执行中
            </span>
          ) : null}
        </div>

        {dialogState.mode === "create" ? (
          <textarea
            value={titleInput}
            onChange={(event) => {
              setTitleInput(event.target.value)
              if (event.target.value.trim()) setTitleError(false)
            }}
            placeholder="任务标题"
            rows={2}
            className={`agent-board-task-title mt-4 min-h-[58px] w-full resize-none border-0 bg-transparent px-0 py-0 text-[22px] font-semibold leading-[1.3] tracking-[-0.01em] text-foreground outline-none placeholder:text-muted-foreground ${titleError ? "rounded-md ring-1 ring-primary ring-offset-1 ring-offset-card" : ""}`}
          />
        ) : (
          <div className="agent-board-task-title mt-4 text-[22px] font-semibold leading-[1.3] tracking-[-0.01em] text-foreground">
            {titleInput}
          </div>
        )}
        {dialogState.mode === "create" ? (
          <textarea
            value={descriptionInput}
            onChange={(event) => setDescriptionInput(event.target.value)}
            placeholder="添加任务背景、输入与验收标准..."
            className="mt-5 min-h-20 w-full resize-none border-0 border-b border-border bg-transparent px-0 pb-5 text-[13.5px] leading-7 text-muted-foreground outline-none placeholder:text-muted-foreground"
          />
        ) : (
          <div className="mt-4 border-b border-border pb-5 text-[13.5px] leading-7 text-muted-foreground">
            {descriptionInput ? <MarkdownContent>{descriptionInput}</MarkdownContent> : "暂无任务描述"}
          </div>
        )}

        <div className="mt-6 text-[11px] font-semibold uppercase tracking-[0.06em] text-muted-foreground">
          对话与活动
        </div>
        <div className="mt-5 space-y-4">
          {activeTaskCurrent ? (
            <div className="flex items-center gap-3">
              <AssigneeAvatar name={activeAssigneeName} type="agent" />
              <span className="text-[12.5px] text-muted-foreground">
                卡片创建并指派给智能体 · 当前{PROGRESS_STATUS_DISPLAY[activeTaskCurrent.status]}
              </span>
              <span className="ml-auto text-[11px] text-muted-foreground">
                {formatRelativeTime(activeTaskCurrent.created_at)}
              </span>
            </div>
          ) : null}

          {activeUserEvents.map((event) => (
            <div key={event.id} className="flex gap-3">
              <div className="mt-1 grid h-6 w-6 shrink-0 place-items-center rounded-full bg-muted text-[11px] font-semibold text-muted-foreground">
                用户
              </div>
              <div className="min-w-0 flex-1 rounded-[8px] border border-border bg-card px-4 py-3">
                <div className="mb-1 flex items-center gap-2">
                  <span className="text-[12.5px] font-semibold text-foreground">用户补充</span>
                  <span className="text-[11px] text-muted-foreground">{formatRelativeTime(event.created_at)}</span>
                </div>
                <div className="whitespace-pre-wrap text-[13px] leading-6 text-muted-foreground">
                  {displayTaskText(event.description)}
                </div>
              </div>
            </div>
          ))}

          {activeTaskReportText || activeTaskTextOutputs.length > 0 || activeProcessEvents.length > 0 ? (
            <div className="flex gap-3">
              <div className="mt-1">
                <AssigneeAvatar name={activeAssigneeName} type="agent" />
              </div>
            <div className="min-w-0 flex-1 rounded-[8px] border border-[hsl(var(--swf-success)/0.3)] bg-[hsl(var(--swf-success-soft))] px-4 py-3">
              <div className="mb-2 flex items-center gap-2">
                <span className="h-2 w-2 rounded-full bg-[hsl(var(--swf-success))]" />
                <span className="text-[12.5px] font-semibold text-[hsl(var(--swf-success))]">
                  智能体 · {activeTaskIsRunning ? "执行中" : "本轮完成"}
                </span>
                <span className="text-[11px] text-[hsl(var(--swf-success))]">
                  {activeTaskCompletionEvent?.created_at ? formatRelativeTime(activeTaskCompletionEvent.created_at) : ""}
                </span>
              </div>
              <div className="whitespace-pre-wrap text-[13px] leading-6 text-[hsl(var(--swf-success))]">
                {displayTaskText(activeTaskReportText || activeRuntime?.text || "智能体已生成任务交付物。")}
              </div>
              {activeTaskTextOutputs.length > 0 ? (
                <div className="mt-3 space-y-2">
                  {activeTaskTextOutputs.map((output, index) => (
                    <div
                      key={`${index}:${output.content}`}
                      className="whitespace-pre-wrap rounded-[8px] border border-[hsl(var(--swf-success)/0.3)] bg-card px-3 py-2.5 text-[13px] leading-6 text-[hsl(var(--swf-success))]"
                    >
                      {displayTaskText(output.content)}
                    </div>
                  ))}
                </div>
              ) : null}
              {activeProcessEvents.length > 0 ? (
                <div className="mt-3 overflow-hidden rounded-[8px] border border-[hsl(var(--swf-success)/0.3)] bg-card">
                  <div className="flex items-center gap-2 border-b border-[hsl(var(--swf-success)/0.3)] px-3 py-2">
                    <ChevronDown size={14} className="text-[hsl(var(--swf-success))]" />
                    <span className="text-[11.5px] text-[hsl(var(--swf-success))]">执行过程</span>
                    <span className="font-mono text-[10.5px] text-[hsl(var(--swf-success))]">
                      {activeProcessEvents.length} 步处理过程
                    </span>
                    <span className="ml-auto text-[10.5px] text-[hsl(var(--swf-success))]">展开</span>
                  </div>
                  <div className="max-h-32 overflow-y-auto bg-card px-3 py-2 dark:bg-transparent">
                    {activeProcessEvents.slice(0, 6).map((event, index) => {
                      const isLast = index === Math.min(activeProcessEvents.length, 6) - 1
                      return (
                        <div key={event.id} className="relative flex gap-2 pb-2 last:pb-0">
                          {!isLast ? (
                            <span className="absolute left-[4px] top-[11px] bottom-[-2px] w-px bg-[hsl(var(--swf-success-soft))]" />
                          ) : null}
                          <span className={`relative z-10 mt-1 h-2.5 w-2.5 shrink-0 rounded-full ${event.kind === "submit_result" ? "bg-[hsl(var(--swf-success))]" : "bg-[hsl(var(--swf-success-soft))]"}`} />
                          <div className="flex min-w-0 flex-1 items-baseline gap-2">
                            <span className="min-w-0 flex-1 truncate text-[11.5px] text-muted-foreground">
                              {displayTaskText(event.description)}
                            </span>
                            <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                              {formatTaskClock(event.created_at)}
                            </span>
                          </div>
                        </div>
                      )
                    })}
                  </div>
                </div>
              ) : null}
              <div className="mt-3 flex flex-wrap gap-2">
                {activeTaskConversationUrl ? (
                  <a
                    href={activeTaskConversationUrl}
                    target="_blank"
                    rel="noreferrer"
                    onClick={dismissDialogForConversation}
                    className="inline-flex items-center gap-1.5 rounded-[8px] border border-[hsl(var(--swf-success)/0.3)] bg-card px-3 py-1.5 text-xs font-medium text-[hsl(var(--swf-success))]"
                    title="这是任务卡片上的后台对话，会在对话页中展示"
                  >
                    <ArrowUpRight size={12} />
                    卡片后台对话
                  </a>
                ) : null}
              </div>
            </div>
          </div>
          ) : activeTaskEvents.length === 0 ? (
            <div className="rounded-[8px] border border-dashed border-border bg-muted/30 px-4 py-8 text-center text-xs text-muted-foreground">
              暂无活动记录
            </div>
          ) : null}
        </div>
      </div>

      {dialogState.mode === "edit" ? (
        <div className="agent-board-task-comment shrink-0 border-t border-border px-8 py-3">
          <div className="rounded-[12px] border border-border bg-card px-3 py-2">
            <textarea
              value={commentInput}
              onChange={(event) => setCommentInput(event.target.value)}
              placeholder="留下评审意见..."
              disabled={isCommentPending}
              rows={1}
              className="h-8 w-full resize-none border-0 bg-transparent px-1 py-0 text-sm outline-none placeholder:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-60"
            />
            <div className="mt-1.5 flex items-center justify-between gap-3">
              <span className="text-[11px] text-muted-foreground">
                评审意见会保存在看板；需要返工时请明确发起返工
              </span>
              <button
                type="button"
                disabled={isCommentPending || !commentInput.trim()}
                className="inline-flex h-8 items-center gap-1.5 rounded-[8px] bg-primary px-4 text-xs font-semibold text-primary-foreground disabled:cursor-not-allowed disabled:opacity-60"
                onClick={() => void handleAddComment()}
              >
                {isCommentPending ? <Loader2 size={12} className="animate-spin" /> : <Send size={12} />}
                发送
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}
