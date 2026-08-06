import { cn } from "../../lib/utils"

const statusConfig: Record<string, { className: string; label: string }> = {
  created: {
    className: "bg-[hsl(var(--muted))] text-[hsl(var(--muted-foreground))]",
    label: "已创建",
  },
  running: {
    className: "bg-[hsl(var(--muted))] text-[hsl(var(--secondary-foreground))]",
    label: "运行中",
  },
  completed: {
    className: "bg-[hsl(var(--swf-success-soft))] text-[hsl(var(--swf-success))]",
    label: "已完成",
  },
  failed: {
    className: "bg-[hsl(var(--destructive)/0.15)] text-[hsl(var(--destructive))]",
    label: "失败",
  },
  interrupted: {
    className: "bg-[hsl(var(--swf-warning-soft))] text-[hsl(var(--swf-warning))]",
    label: "已中断",
  },
  waiting_for_input: {
    className: "bg-[hsl(var(--swf-warning-soft))] text-[hsl(var(--swf-warning))]",
    label: "等待输入",
  },
  pending: {
    className: "bg-[hsl(var(--muted))] text-[hsl(var(--muted-foreground))]",
    label: "待处理",
  },
  in_progress: {
    className: "bg-[hsl(var(--muted))] text-[hsl(var(--secondary-foreground))]",
    label: "进行中",
  },
  done: {
    className: "bg-[hsl(var(--swf-success-soft))] text-[hsl(var(--swf-success))]",
    label: "完成",
  },
  info: {
    className: "bg-[hsl(var(--muted))] text-[hsl(var(--muted-foreground))]",
    label: "信息",
  },
  error: {
    className: "bg-[hsl(var(--destructive)/0.15)] text-[hsl(var(--destructive))]",
    label: "错误",
  },
  skipped: {
    className: "bg-[hsl(var(--muted)/0.5)] text-[hsl(var(--muted-foreground)/0.6)]",
    label: "已跳过",
  },
  example: {
    className: "bg-[hsl(var(--muted))] text-[hsl(var(--muted-foreground))]",
    label: "示例",
  },
}

const defaultConfig = {
  className: "bg-[hsl(var(--muted))] text-[hsl(var(--muted-foreground))]",
  label: "",
}

export function StatusBadge({ status }: { status: string }) {
  const config = statusConfig[status] ?? defaultConfig
  return (
    <span
      className={cn(
        "inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-medium tracking-wide",
        config.className,
      )}
    >
      {config.label || status}
    </span>
  )
}
