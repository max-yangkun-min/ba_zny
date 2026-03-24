import { useSkills } from "../../hooks/use-skills"

export function SkillStatusBar() {
  const { data, error, loading } = useSkills()
  const count = data.length

  const status = loading ? "loading" : error ? "error" : "connected"

  const toneClass =
    status === "connected" && count > 0
      ? "text-emerald-600 dark:text-emerald-400"
      : "text-[hsl(var(--muted-foreground))]"

  const text =
    status === "loading"
      ? "正在连接 Skill Registry..."
      : status === "connected"
        ? count > 0
          ? `已连接 · ${count} 个技能`
          : "已连接 · 暂无技能"
        : "Skill Registry 未连接"

  return (
    <div className="bg-[hsl(var(--background))] px-4 pt-3">
      <div className="mx-auto max-w-3xl">
        <div className="flex items-center gap-2 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card)/0.55)] px-3 py-2 text-xs">
          <span
            className={`inline-block h-1.5 w-1.5 rounded-full ${
              status === "connected" && count > 0
                ? "bg-emerald-500"
                : status === "loading"
                  ? "bg-amber-400"
                  : "bg-[hsl(var(--muted-foreground))]"
            }`}
          />
          <span className={toneClass}>{text}</span>
        </div>
      </div>
    </div>
  )
}
