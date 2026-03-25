import { useBackgroundTasks } from "../../hooks/use-background-tasks"
import { useSkillStats } from "../../hooks/use-skill-stats"

export function SkillStatusBar({ sessionId }: { sessionId: string }) {
  const { data: skillStats, error, loading } = useSkillStats(sessionId)
  const { data: tasks } = useBackgroundTasks(sessionId)
  const runningTasks = tasks.filter((task) => task.status === "running").length
  const statsReady = !loading && !error
  const skillStoreConnected = statsReady && skillStats.remote_connected

  const items = [
    {
      key: "bg",
      dotClass: runningTasks > 0 ? "bg-amber-400" : "bg-[hsl(var(--muted-foreground))]",
      text: `后台任务 ${runningTasks}`,
    },
    {
      key: "loaded",
      dotClass: statsReady ? "bg-emerald-500" : "bg-[hsl(var(--muted-foreground))]",
      text: statsReady ? `已加载 ${skillStats.loaded_skill_count} 个技能` : "技能状态不可用",
    },
    {
      key: "total",
      dotClass: skillStoreConnected ? "bg-emerald-500" : "bg-[hsl(var(--muted-foreground))]",
      text: skillStoreConnected
        ? `技能商店 ${skillStats.remote_skill_count} 个可用`
        : "技能商店不可用",
    },
  ]

  return (
    <div className="bg-[hsl(var(--background))] px-5 pt-2">
      <div className="mx-auto max-w-3xl">
        <div className="flex flex-wrap items-center gap-2 text-[10px] text-[#4B5563]">
          {items.map((item, index) => (
            <div key={item.key} className="flex items-center gap-2">
              {index > 0 && <span className="text-[hsl(var(--border))]">·</span>}
              <span className={`inline-block h-1.5 w-1.5 rounded-full ${item.dotClass}`} />
              <span className="font-mono">{item.text}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
