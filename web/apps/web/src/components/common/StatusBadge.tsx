import { cn } from "@/lib/utils"

const statusColors: Record<string, string> = {
  created: "bg-zinc-800 text-zinc-400",
  running: "bg-blue-500/15 text-blue-400",
  completed: "bg-emerald-500/15 text-emerald-400",
  failed: "bg-red-500/15 text-red-400",
  interrupted: "bg-amber-500/15 text-amber-400",
  waiting_for_input: "bg-violet-500/15 text-violet-400",
  pending: "bg-zinc-800 text-zinc-500",
  in_progress: "bg-blue-500/15 text-blue-400",
  done: "bg-emerald-500/15 text-emerald-400",
  skipped: "bg-zinc-800/50 text-zinc-600",
}

export function StatusBadge({ status }: { status: string }) {
  return (
    <span
      className={cn(
        "inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-medium tracking-wide",
        statusColors[status] ?? "bg-zinc-800 text-zinc-400",
      )}
    >
      {status}
    </span>
  )
}
