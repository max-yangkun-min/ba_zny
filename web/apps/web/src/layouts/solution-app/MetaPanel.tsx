import { cn } from "@blade-hq/agent-kit/react"
import type { SolutionAppState } from "@blade-hq/agent-kit/react"

type MetaEntry = SolutionAppState["meta"][string]

const colorMap: Record<string, string> = {
  red: "text-red-600 dark:text-red-400",
  amber: "text-amber-600 dark:text-amber-400",
  green: "text-emerald-600 dark:text-emerald-400",
  blue: "text-blue-600 dark:text-blue-400",
}

export function MetaPanel({
  entries,
  className,
}: {
  entries: Record<string, MetaEntry> | undefined
  className?: string
}) {
  if (!entries || Object.keys(entries).length === 0) return null

  return (
    <div className={cn("flex flex-col gap-1.5 text-xs", className)}>
      {Object.values(entries).map((entry) => (
        <div key={entry.label} className="flex items-center gap-2">
          <span className="w-16 text-right text-muted-foreground">{entry.label}</span>
          <span className={cn("font-medium text-foreground", entry.color && colorMap[entry.color])}>
            {entry.value}
          </span>
        </div>
      ))}
    </div>
  )
}
