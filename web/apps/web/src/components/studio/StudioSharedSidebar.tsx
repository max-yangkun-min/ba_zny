import { SidebarUserFooter } from "../layout/SidebarUserFooter"

export function StudioSharedSidebar({
  activeKey,
  onGoSolution,
  onGoAgent,
  onGoUser,
  onGoSkill,
  onGoDesign,
}: {
  activeKey: "solution" | "agent" | "user" | "skill" | "design"
  onGoSolution: () => void
  onGoAgent: () => void
  onGoUser?: () => void
  onGoSkill?: () => void
  onGoDesign?: () => void
}) {
  return (
    <aside className="flex w-36 shrink-0 flex-col border-r border-border bg-muted/35">
      <div className="mb-5 pl-4 pt-5 text-xl font-semibold">方案工作区</div>
      <div className="min-h-0 flex-1 space-y-2">
        <button
          className={`w-full px-3 py-2 text-left text-sm font-medium transition ${
            activeKey === "solution"
              ? "bg-card text-foreground shadow-sm"
              : "text-muted-foreground hover:bg-card/40"
          }`}
          onClick={onGoSolution}
          type="button"
        >
          拓扑
        </button>
        <button
          className={`w-full px-3 py-2 text-left text-sm font-medium transition ${
            activeKey === "agent"
              ? "bg-card text-foreground shadow-sm"
              : "text-muted-foreground hover:bg-card/40"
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
                ? "bg-card text-foreground shadow-sm"
                : "text-muted-foreground hover:bg-card/40"
            }`}
            onClick={onGoUser}
            type="button"
          >
            用户
          </button>
        ) : null}
        {onGoSkill ? (
          <button
            className={`w-full px-3 py-2 text-left text-sm font-medium transition ${
              activeKey === "skill"
                ? "bg-card text-foreground shadow-sm"
                : "text-muted-foreground hover:bg-card/40"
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
                ? "bg-card text-foreground shadow-sm"
                : "text-muted-foreground hover:bg-card/40"
            }`}
            onClick={onGoDesign}
            type="button"
          >
            设计
          </button>
        ) : null}
      </div>
      <div className="p-2">
        <SidebarUserFooter />
      </div>
    </aside>
  )
}
