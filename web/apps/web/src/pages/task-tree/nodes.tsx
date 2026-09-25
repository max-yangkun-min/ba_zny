import { TouchMoreActions } from "@/components/common/HoverRowActions"
import { Handle, Position } from "@xyflow/react"
import { ArrowUpRight, Bot, Kanban, ListPlus, Loader2, MessageSquare, Minus, Plus, User } from "lucide-react"
import { useState } from "react"
import { DIM, STATUS_CLASS, STATUS_LABEL, type TaskStartInput, type TaskStatus } from "./types"

// ── custom nodes ──────────────────────────────────────────────────────────

// 连线端点：左侧（入边）隐藏黑点；右侧（出边）当有后代时做成圆形折叠控件。
interface CollapseData {
  hasChildren?: boolean
  collapsed?: boolean
  onToggleCollapse?: () => void
  onCreateTask?: () => void
}

// 能悬停的设备：悬停节点时在右侧列间距里浮出「新建任务」。触屏上没有悬停，这个按钮常显
// 会压住下一列（它约 124px 宽，列间距只有 60px），所以触屏上隐藏它，改用节点内的「更多」。
function NodeCreateButton({ onCreateTask }: { onCreateTask?: () => void }) {
  if (!onCreateTask) return null
  return <button type="button" title="新建任务" onClick={(e) => { e.stopPropagation(); onCreateTask() }} className="group absolute -right-[124px] top-1/2 z-[100] flex -translate-y-1/2 items-center opacity-0 transition-opacity hover:opacity-100 [div:hover>&]:opacity-100 [@media(hover:none)]:hidden"><span className="h-px w-4 bg-border" /><span className="inline-flex h-9 items-center gap-1.5 whitespace-nowrap rounded-lg border border-border bg-background px-3 text-xs font-medium text-foreground shadow-md hover:bg-muted"><ListPlus size={16} />新建任务</span></button>
}

/**
 * 触屏设备上的节点操作入口：节点里一个「更多」按钮，点开给出「在这次对话下新建任务」。
 * 放在节点内部，不占列间距；能悬停的设备上不显示（display:none，不影响布局）。
 * `nodrag nopan` 让点按钮时 React Flow 不把它当成拖动节点或平移画布。
 */
function NodeTouchActions({
  onCreateTask,
  className,
}: {
  onCreateTask?: () => void
  className?: string
}) {
  if (!onCreateTask) return null
  return (
    <TouchMoreActions
      triggerClassName={`nodrag nopan hidden shrink-0 bg-background/80 [@media(hover:none)]:grid ${className ?? ""}`}
      className="p-1"
    >
      <button
        type="button"
        onClick={onCreateTask}
        className="inline-flex h-9 items-center gap-1.5 whitespace-nowrap rounded-md px-3 text-xs font-medium text-foreground hover:bg-muted"
      >
        <ListPlus size={16} />
        新建任务
      </button>
    </TouchMoreActions>
  )
}

function NodeHandles({ hasChildren, collapsed, onToggleCollapse }: CollapseData) {
  return (
    <>
      <Handle
        type="target"
        position={Position.Left}
        className="!h-1.5 !w-1.5 !min-w-0 !border-0 !bg-transparent"
      />
      {hasChildren ? (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation()
            onToggleCollapse?.()
          }}
          className="absolute right-0 top-1/2 z-10 grid h-5 w-5 -translate-y-1/2 translate-x-1/2 place-items-center rounded-full border border-border bg-background text-foreground transition hover:bg-muted"
          title={collapsed ? "展开后续节点" : "收起后续节点"}
        >
          {collapsed ? <Plus size={12} /> : <Minus size={12} />}
        </button>
      ) : null}
      <Handle
        type="source"
        position={Position.Right}
        className="!h-1.5 !w-1.5 !min-w-0 !border-0 !bg-transparent"
      />
    </>
  )
}

function RootNode({ data }: { data: { label: string } & CollapseData }) {
  return (
    <div
      className="relative z-30 flex h-full items-center justify-center overflow-visible rounded-[12px] border border-border bg-muted px-4 text-center text-base font-semibold text-foreground"
      style={{ width: DIM.root.w, height: DIM.root.h }}
    >
      <span className="line-clamp-3">{data.label}</span>
      <NodeCreateButton onCreateTask={data.onCreateTask} />
      <NodeTouchActions onCreateTask={data.onCreateTask} className="absolute right-1.5 top-1.5" />
      <NodeHandles
        hasChildren={data.hasChildren}
        collapsed={data.collapsed}
        onToggleCollapse={data.onToggleCollapse}
      />
    </div>
  )
}

// 对话节点：柔和的"气泡"观感——圆角、muted 底、左侧圆形头像图标，明显区别于看板卡。
function SessionNode({
  data,
}: {
  data: {
    title: string
    owner?: string | null
    boardTaskId?: number | null
    onCreateTask?: () => void
  } & CollapseData
}) {
  return (
    <div
      className="relative z-30 flex h-full items-center gap-2.5 overflow-visible rounded-[16px] border border-border bg-muted/50 px-3"
      style={{ width: DIM.session.w, height: DIM.session.h }}
    >
      <span className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-background text-muted-foreground">
        <MessageSquare size={16} />
      </span>
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="truncate text-[12.5px] font-medium text-foreground">
          {data.title}
        </span>
        <span className="inline-flex items-center gap-1 text-[10px] text-muted-foreground">
          <User size={10} />
          {data.owner || "对话"}
        </span>
      </div>
      <NodeCreateButton onCreateTask={data.onCreateTask} />
      <NodeTouchActions onCreateTask={data.onCreateTask} className="ml-auto" />
      <NodeHandles
        hasChildren={data.hasChildren}
        collapsed={data.collapsed}
        onToggleCollapse={data.onToggleCollapse}
      />
    </div>
  )
}

// 看板节点：硬朗的卡片——左侧蓝色强调条 + 状态 pill，明显区别于对话气泡。
// 智能体执行会话（headless）直接嵌进卡片底部，不再单独成节点。
function TaskNode({
  data,
}: {
  data: {
    taskId: number
    title: string
    description: string
    status: TaskStatus
    assigneeType: "user" | "agent"
    assigneeName: string
    agentSessionId?: string | null
    cardHeight?: number
    isMine?: boolean
    isReviewer?: boolean
    canStart?: boolean
    onStart?: (task: TaskStartInput) => void | Promise<void>
  } & CollapseData
}) {
  const [starting, setStarting] = useState(false)
  // 需要我处理时整卡高亮：我的任务且待办→「我的待办」；我派发且待确认→「待我确认」。
  const isMyTodo = Boolean(data.isMine) && data.status === "todo"
  const isMyReview = Boolean(data.isReviewer) && data.status === "review"
  const highlight = isMyTodo || isMyReview
  return (
    <div
      className="relative h-full"
      style={{ width: DIM.task.w, height: data.cardHeight ?? DIM.task.h }}
    >
      <div
        className={`flex h-full flex-col overflow-hidden rounded-[8px] border ${
          highlight
            ? "border-border bg-muted ring-1 ring-border"
            : data.agentSessionId
              ? "border-border bg-muted"
              : "border-border bg-card"
        }`}
      >
        <div className="flex flex-1 flex-col justify-between px-3 py-2.5">
        <div className="flex items-start gap-2">
          <Kanban size={14} className="mt-0.5 shrink-0 text-foreground" />
          <span className="line-clamp-2 flex-1 text-[12.5px] font-semibold leading-5 text-foreground">
            {data.title}
          </span>
          <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
            #{data.taskId}
          </span>
        </div>
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex min-w-0 items-center gap-1 text-[10.5px] text-muted-foreground">
            {data.assigneeType === "agent" ? (
              <Bot size={12} className="shrink-0" />
            ) : (
              <User size={12} className="shrink-0" />
            )}
            <span className="max-w-[110px] truncate">
              {data.assigneeType === "agent"
                ? data.assigneeName && data.assigneeName !== "default"
                  ? data.assigneeName
                  : "agent"
                : data.assigneeName || "未分配"}
            </span>
          </span>
          <span className="flex shrink-0 items-center gap-1">
            <span
              className={`rounded-full px-2 py-0.5 text-[9.5px] font-semibold ${
                highlight ? "bg-primary text-primary-foreground" : STATUS_CLASS[data.status]
              }`}
            >
              {isMyTodo ? "我的待办" : isMyReview ? "待我确认" : STATUS_LABEL[data.status]}
            </span>
            {data.canStart ? (
              <button
                type="button"
                disabled={starting}
                onClick={(event) => {
                  event.stopPropagation()
                  setStarting(true)
                  void Promise.resolve(
                    data.onStart?.({
                      taskId: data.taskId,
                      title: data.title,
                      description: data.description,
                    }),
                  ).finally(() => setStarting(false))
                }}
                className="inline-flex items-center gap-1 rounded-[6px] border border-border bg-muted px-2 py-0.5 text-[9.5px] font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50"
                title="这个任务指派给了你，点击发起会话开始处理"
              >
                {starting ? (
                  <Loader2 size={10} className="animate-spin" />
                ) : (
                  <ArrowUpRight size={10} />
                )}
                <span>{starting ? "启动中" : "开始"}</span>
              </button>
            ) : null}
          </span>
        </div>
      </div>
      </div>
      <NodeHandles
        hasChildren={data.hasChildren}
        collapsed={data.collapsed}
        onToggleCollapse={data.onToggleCollapse}
      />
    </div>
  )
}

export const nodeTypes = { root: RootNode, session: SessionNode, task: TaskNode }
