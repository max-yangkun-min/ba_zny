export function StudioSharedSidebar({
  activeKey,
  onGoSolution,
  onGoAgent,
}: {
  activeKey: "solution" | "agent"
  onGoSolution: () => void
  onGoAgent: () => void
}) {
  return (
    <aside className="w-72 border-r border-[hsl(var(--border))] bg-[hsl(var(--muted)/0.35)] p-4">
      <div className="mb-5 text-xl font-semibold">方案工作区</div>
      <div className="space-y-2">
        <button
          className={`w-full rounded-lg px-3 py-2 text-left text-sm font-medium transition ${
            activeKey === "solution"
              ? "bg-[hsl(var(--card))] text-[hsl(var(--foreground))] shadow-sm"
              : "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--card)/0.4)]"
          }`}
          onClick={onGoSolution}
          type="button"
        >
          方案
        </button>
        <button
          className={`w-full rounded-lg px-3 py-2 text-left text-sm font-medium transition ${
            activeKey === "agent"
              ? "bg-[hsl(var(--card))] text-[hsl(var(--foreground))] shadow-sm"
              : "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--card)/0.4)]"
          }`}
          onClick={onGoAgent}
          type="button"
        >
          智能体
        </button>
      </div>
    </aside>
  )
}

