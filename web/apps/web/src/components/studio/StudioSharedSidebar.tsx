import { SidebarUserFooter } from "../layout/SidebarUserFooter"

export function StudioSharedSidebar({
  activeKey,
  onGoSolution,
  onGoAgent,
  onGoUser,
  onGoWork,
  onGoSkill,
  onGoDesign,
  onGoLLM,
}: {
  activeKey: "solution" | "agent" | "user" | "work" | "skill" | "design" | "llm"
  onGoSolution: () => void
  onGoAgent: () => void
  onGoUser?: () => void
  onGoWork?: () => void
  onGoSkill?: () => void
  onGoDesign?: () => void
  onGoLLM?: () => void
}) {
  return (
    <aside className="flex w-36 shrink-0 flex-col border-r border-[hsl(var(--border))] bg-[hsl(var(--muted)/0.35)]">
      <div className="mb-5 pl-4 pt-5 text-xl font-semibold">方案工作区</div>
      <div className="min-h-0 flex-1 space-y-2">
        <button
          className={`w-full px-3 py-2 text-left text-sm font-medium transition ${
            activeKey === "solution"
              ? "bg-[hsl(var(--card))] text-[hsl(var(--foreground))] shadow-sm"
              : "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--card)/0.4)]"
          }`}
          onClick={onGoSolution}
          type="button"
        >
          拓扑
        </button>
        <button
          className={`w-full px-3 py-2 text-left text-sm font-medium transition ${
            activeKey === "agent"
              ? "bg-[hsl(var(--card))] text-[hsl(var(--foreground))] shadow-sm"
              : "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--card)/0.4)]"
          }`}
          onClick={onGoAgent}
          type="button"
        >
          智能体
        </button>
        {onGoUser ? (
          <button
            className={`w-full px-3 py-2 text-left text-sm font-medium transition ${
              activeKey === "user"
                ? "bg-[hsl(var(--card))] text-[hsl(var(--foreground))] shadow-sm"
                : "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--card)/0.4)]"
            }`}
            onClick={onGoUser}
            type="button"
          >
            用户
          </button>
        ) : null}
        {onGoWork ? (
          <button
            className={`w-full px-3 py-2 text-left text-sm font-medium transition ${
              activeKey === "work"
                ? "bg-[hsl(var(--card))] text-[hsl(var(--foreground))] shadow-sm"
                : "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--card)/0.4)]"
            }`}
            onClick={onGoWork}
            type="button"
          >
            工作
          </button>
        ) : null}
        {onGoSkill ? (
          <button
            className={`w-full px-3 py-2 text-left text-sm font-medium transition ${
              activeKey === "skill"
                ? "bg-[hsl(var(--card))] text-[hsl(var(--foreground))] shadow-sm"
                : "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--card)/0.4)]"
            }`}
            onClick={onGoSkill}
            type="button"
          >
            技能
          </button>
        ) : null}
        {onGoDesign ? (
          <button
            className={`w-full px-3 py-2 text-left text-sm font-medium transition ${
              activeKey === "design"
                ? "bg-[hsl(var(--card))] text-[hsl(var(--foreground))] shadow-sm"
                : "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--card)/0.4)]"
            }`}
            onClick={onGoDesign}
            type="button"
          >
            设计
          </button>
        ) : null}
        {onGoLLM ? (
          <button
            className={`w-full px-3 py-2 text-left text-sm font-medium transition ${
              activeKey === "llm"
                ? "bg-[hsl(var(--card))] text-[hsl(var(--foreground))] shadow-sm"
                : "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--card)/0.4)]"
            }`}
            onClick={onGoLLM}
            type="button"
          >
            LLM 观测
          </button>
        ) : null}
      </div>
      <div className="p-2">
        <SidebarUserFooter />
      </div>
    </aside>
  )
}
