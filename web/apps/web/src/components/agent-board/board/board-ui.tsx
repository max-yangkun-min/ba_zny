import { Archive, Bot, CircleCheck, CircleDashed, CircleDot, RefreshCw } from "lucide-react"
import type { BoardAssigneeType } from "../api/types"
import { getAssigneeInitial } from "./board-model"

export function EmptyTaskGuidance({
  compact = false,
  neutral = false,
}: {
  compact?: boolean
  // 普通对话不是软件项目，"看板开发""提交变更"这些引导在合同审阅、公文撰写里
  // 是无关指令。
  neutral?: boolean
}) {
  return (
    <div
      className={`rounded-[8px] border border-dashed border-border bg-muted px-4 text-left text-[13px] leading-6 text-foreground ${
        compact ? "py-7" : "py-5"
      }`}
    >
      <div className="text-[15px] font-semibold text-foreground">当前没有后台任务</div>
      <div className="mt-2">
        {neutral
          ? "可以把能独立做完的事交给后台智能体，进度会显示在这里，你继续聊别的。"
          : "可以在对话里告诉智能体进行看板开发，智能体会根据项目需求拆分任务并在这里跟踪进度。"}
      </div>
      <div className="mt-3 rounded-[8px] border border-border bg-card/70 px-3 py-2.5 text-[13px] font-medium leading-6 text-foreground">
        {neutral
          ? "示例：把这份合同的付款条款逐条核对一遍，产出一份要点清单，做完告诉我。"
          : "示例：请根据当前项目需求进行看板开发，先拆分任务，再安排智能体并行实现、修复问题并提交变更。"}
      </div>
    </div>
  )
}

export function EmptyBoardGuidance() {
  return (
    <div className="pointer-events-none absolute inset-x-6 top-16 z-10">
      <div className="mx-auto max-w-3xl rounded-[12px] border border-border bg-card/92 px-6 py-5 text-left backdrop-blur">
        <div className="text-base font-semibold text-foreground">当前没有看板任务</div>
        <p className="mt-2 text-sm leading-6 text-foreground">
          可以在对话里告诉智能体进行看板开发，智能体会根据项目需求拆分任务并在这里跟踪进度。
        </p>
        <div className="mt-4 rounded-[8px] border border-border bg-muted px-4 py-3 text-sm font-medium leading-6 text-foreground">
          示例：请根据当前项目需求进行看板开发，先拆分任务，再安排智能体并行实现、修复问题并提交变更。
        </div>
      </div>
    </div>
  )
}

export function EmptyColumnPlaceholder() {
  return (
    <div className="rounded-[8px] border border-dashed border-border px-3 py-5 text-center text-xs text-muted-foreground/65">
      无任务
    </div>
  )
}

export function StatusFlowIcon({ status, size = 14 }: { status: string; size?: number }) {
  const commonClass = "shrink-0"
  if (status === "todo") {
    return <CircleDashed size={size} className={`${commonClass} text-foreground`} aria-label="Todo" />
  }
  if (status === "running") {
    return <RefreshCw size={size} className={`${commonClass} text-[hsl(var(--swf-warning))]`} aria-label="Running" />
  }
  if (status === "review") {
    return <CircleDot size={size} className={`${commonClass} text-[hsl(var(--swf-warning))]`} aria-label="Review" />
  }
  if (status === "done") {
    return <CircleCheck size={size} className={`${commonClass} text-[hsl(var(--swf-success))]`} aria-label="Done" />
  }
  if (status === "archive") {
    return <Archive size={size} className={`${commonClass} text-muted-foreground`} aria-label="Archive" />
  }
  return null
}

export function AssigneeAvatar({ name, type }: { name: string; type: BoardAssigneeType }) {
  if (type === "agent") {
    return (
      <span
        className="inline-flex h-6 w-6 items-center justify-center rounded-[8px] bg-primary text-primary-foreground shadow-[0_0_0_3px_hsl(var(--card))]"
        title={name}
      >
        <Bot size={14} />
      </span>
    )
  }

  return (
    <span className="relative inline-flex h-6 w-6 items-center justify-center" title={name}>
      <span className="grid h-6 w-6 place-items-center rounded-full bg-muted text-[10px] font-medium text-secondary-foreground">
        {getAssigneeInitial(name)}
      </span>
    </span>
  )
}
