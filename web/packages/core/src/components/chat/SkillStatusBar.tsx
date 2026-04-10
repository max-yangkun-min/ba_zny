import { useBackgroundTasks } from "../../hooks/use-background-tasks"
import { useSkillStats } from "../../hooks/use-skill-stats"

export function SkillStatusBar({ sessionId }: { sessionId: string }) {
  const { data: skillStats, error, loading } = useSkillStats(sessionId)
  const { data: tasks } = useBackgroundTasks(sessionId)
  const runningTaskItems = tasks.filter((task) => task.status === "running")
  const runningTasks = runningTaskItems.length
  const statsReady = !loading && !error
  const skillStoreConnected = statsReady && skillStats.remote_connected
  const loadedSkillNames = skillStats.loaded_skill_names ?? []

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
        <div className="flex flex-wrap items-center gap-2 text-[10px] text-[hsl(var(--muted-foreground))]">
          {items.map((item, index) => (
            <div key={item.key} className="flex items-center gap-2">
              {index > 0 && <span className="text-[hsl(var(--border))]">·</span>}
              <span className={`inline-block h-1.5 w-1.5 rounded-full ${item.dotClass}`} />
              {item.key === "bg" ? (
                <div className="group relative">
                  <span className="cursor-help font-mono">{item.text}</span>
                  {runningTaskItems.length > 0 ? (
                    <div className="pointer-events-none absolute bottom-full left-1/2 z-20 mb-2 hidden w-64 max-w-[min(20rem,calc(100vw-2rem))] -translate-x-1/2 rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-[11px] text-slate-100 shadow-xl group-hover:block">
                      <div className="mb-1 text-[10px] font-semibold uppercase tracking-[0.08em] text-slate-400">
                        运行中任务
                      </div>
                      <div className="max-h-40 overflow-y-auto">
                        {runningTaskItems.map((task) => (
                          <div key={task.id} className="flex items-start gap-2 py-1 leading-relaxed">
                            <span className="mt-1.5 inline-block h-2 w-2 shrink-0 rounded-full border border-amber-300 bg-transparent" />
                            <div className="min-w-0">
                              <div className="font-medium">{task.id}</div>
                              <div className="break-words text-slate-300/85">
                                {task.description || task.command}
                              </div>
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  ) : null}
                </div>
              ) : item.key === "loaded" ? (
                <div className="group relative">
                  <span className="cursor-help font-mono">{item.text}</span>
                  {statsReady && loadedSkillNames.length > 0 ? (
                    <div className="pointer-events-none absolute bottom-full left-1/2 z-20 mb-2 hidden w-64 max-w-[min(20rem,calc(100vw-2rem))] -translate-x-1/2 rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-[11px] text-slate-100 shadow-xl group-hover:block">
                      <div className="mb-1 text-[10px] font-semibold uppercase tracking-[0.08em] text-slate-400">
                        已加载技能
                      </div>
                      <div className="max-h-40 overflow-y-auto">
                        {loadedSkillNames.map((skillName) => (
                          <div
                            key={skillName}
                            className="flex items-start gap-2 py-1 leading-relaxed"
                          >
                            <span className="mt-1.5 inline-block h-2 w-2 shrink-0 rounded-full border border-emerald-300 bg-transparent" />
                            <span className="break-words">{skillName}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  ) : null}
                </div>
              ) : (
                <span className="font-mono">{item.text}</span>
              )}
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
