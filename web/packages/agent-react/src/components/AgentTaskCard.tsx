import { Bot, ChevronRight, CircleHelp, Loader2 } from "lucide-react"
import { type ReactNode, useEffect, useState } from "react"
import { cn } from "../lib/utils"

export type AgentTaskStatus = "running" | "waiting_input" | "completed" | "failed" | "cancelled"

export interface AgentTaskCardProps {
  title: string
  status: AgentTaskStatus
  activity?: string
  children?: ReactNode
  className?: string
  recordId?: string
}

const STATUS_LABELS: Record<AgentTaskStatus, string> = {
  running: "进行中",
  waiting_input: "等待回答",
  completed: "已完成",
  failed: "执行失败",
  cancelled: "已停止",
}

/** Shared child-agent boundary; activity remains visible while details are collapsed. */
export function AgentTaskCard({ title, status, activity, children, className, recordId }: AgentTaskCardProps) {
  const waiting = status === "waiting_input"
  const [open, setOpen] = useState(waiting)
  useEffect(() => {
    if (waiting) setOpen(true)
  }, [waiting])

  return (
    <details
      part="agent-loop"
      data-agent-card={status}
      data-list-record-id={recordId}
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
      className={cn(
        "blade-chat-agent-loop my-2 min-w-0 rounded-xl border border-l-[3px] bg-[hsl(var(--card))] scroll-mt-4",
        waiting
          ? "border-amber-500/50 bg-amber-500/5"
          : status === "failed" ? "border-red-500/40" : "border-[hsl(var(--border))] border-l-[hsl(var(--primary))]/50",
        className,
      )}
    >
      <summary className="flex cursor-pointer list-none items-start gap-2.5 rounded-xl px-3 py-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-[hsl(var(--ring))] [&::-webkit-details-marker]:hidden">
        {waiting ? (
          <CircleHelp size={18} aria-hidden="true" className="mt-0.5 shrink-0 text-amber-600 motion-safe:animate-pulse" />
        ) : <Bot size={18} aria-hidden="true" className="mt-0.5 shrink-0 text-[hsl(var(--primary))]" />}
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[hsl(var(--muted-foreground))]">
            <span>子智能体</span>
            <span className={cn("inline-flex items-center gap-1", waiting && "font-semibold text-amber-600")}>
              {status === "running" ? <Loader2 size={12} aria-hidden="true" className="motion-safe:animate-spin" /> : null}
              {STATUS_LABELS[status]}
            </span>
          </span>
          <span className="mt-1 block break-words text-sm font-medium text-[hsl(var(--foreground))]">{title}</span>
          {activity ? <span className="mt-1 block truncate text-xs text-[hsl(var(--muted-foreground))]" title={activity}>{activity}</span> : null}
        </span>
        <ChevronRight size={15} aria-hidden="true" className={cn("mt-1 shrink-0 text-[hsl(var(--muted-foreground))] transition-transform motion-reduce:transition-none", open && "rotate-90")} />
      </summary>
      <div className="min-w-0 border-t border-[hsl(var(--border))] px-3 py-2">{children}</div>
    </details>
  )
}
