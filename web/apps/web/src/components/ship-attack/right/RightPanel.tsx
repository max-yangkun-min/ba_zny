import { Clock, Maximize2 } from "lucide-react"

export function RightPanel() {
  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* Header */}
      <div className="flex items-center justify-between border-b border-[hsl(var(--border))] px-3 py-2.5">
        <span className="text-sm font-semibold text-[hsl(var(--foreground))]">过程展示</span>
        <button
          type="button"
          className="text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
        >
          <Maximize2 size={14} />
        </button>
      </div>
      {/* Placeholder */}
      <div className="flex flex-1 flex-col items-center justify-center text-[hsl(var(--muted-foreground))]">
        <Clock size={28} className="mb-2 opacity-40" />
        <span className="text-sm">即将推出</span>
      </div>
    </div>
  )
}
