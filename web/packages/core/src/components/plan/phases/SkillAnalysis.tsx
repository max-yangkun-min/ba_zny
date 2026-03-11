import { BookOpen, Link2 } from "lucide-react"
import { cn } from "../../../lib/utils"
import type { SkillInfo } from "../types"

interface Props {
  skills: SkillInfo[]
  expandedCount: number
  active: boolean
}

/** Extract numbered steps from markdown content (e.g. "1. foo\n2. bar") */
function extractSteps(content: string): string[] {
  return content
    .split("\n")
    .filter((line) => /^\d+\.\s/.test(line.trim()))
    .map((line) => line.trim().replace(/^\d+\.\s*/, ""))
    .slice(0, 5)
}

/** Extract the short name from a potentially path-prefixed name like "agent_env/IT环境开通" */
function shortName(name: string): string {
  const idx = name.lastIndexOf("/")
  return idx >= 0 ? name.slice(idx + 1) : name
}

export function SkillAnalysis({ skills, expandedCount, active }: Props) {
  return (
    <div
      className={cn(
        "transition-opacity duration-500",
        active ? "opacity-100" : "pointer-events-none opacity-0",
      )}
    >
      <div className="columns-2 gap-4">
        {skills.map((skill, i) => {
          const expanded = i < expandedCount
          const expanding = i === expandedCount - 1 && expandedCount < skills.length
          const steps = skill.content ? extractSteps(skill.content) : []
          return (
            <div
              key={skill.name}
              className={cn(
                "mb-4 break-inside-avoid overflow-hidden rounded-xl border transition-all duration-500",
                expanded
                  ? "border-[hsl(var(--primary)/0.4)] bg-[hsl(var(--card))] shadow-lg shadow-[hsl(var(--primary)/0.05)]"
                  : "border-[hsl(var(--border))] bg-[hsl(var(--card)/0.6)]",
              )}
            >
              {/* Header */}
              <div className="flex items-center gap-2 px-4 py-3">
                <BookOpen
                  size={15}
                  className={cn(
                    "shrink-0 transition-colors",
                    expanded ? "text-[hsl(var(--primary))]" : "text-[hsl(var(--muted-foreground))]",
                  )}
                />
                <span className="min-w-0 truncate text-[15px] font-semibold text-[hsl(var(--foreground))]">
                  {shortName(skill.name)}
                </span>
                {expanding && (
                  <span className="ml-auto h-2 w-2 shrink-0 animate-pulse rounded-full bg-[hsl(var(--primary))]" />
                )}
              </div>

              {/* Description */}
              <div className="border-t border-[hsl(var(--border)/0.5)] px-4 py-2.5">
                <p className="text-sm leading-relaxed text-[hsl(var(--muted-foreground))]">
                  {skill.description}
                </p>
              </div>

              {/* Expanded content */}
              <div
                className={cn(
                  "overflow-hidden transition-all duration-500",
                  expanded ? "max-h-60 opacity-100" : "max-h-0 opacity-0",
                )}
              >
                <div className="border-t border-[hsl(var(--border)/0.5)] px-4 py-2.5">
                  {skill.references && skill.references.length > 0 && (
                    <div className="mb-2 flex flex-wrap gap-1.5">
                      {skill.references.map((ref, refIdx) => (
                        <span
                          key={`${refIdx}-${ref}`}
                          className="inline-flex items-center gap-1 rounded-md bg-[hsl(var(--primary)/0.1)] px-2 py-0.5 text-xs text-[hsl(var(--primary))]"
                        >
                          <Link2 size={10} />
                          {ref}
                        </span>
                      ))}
                    </div>
                  )}
                  {steps.length > 0 && (
                    <ol className="list-inside list-decimal space-y-0.5 text-sm leading-relaxed text-[hsl(var(--muted-foreground)/0.8)]">
                      {steps.map((step, idx) => (
                        <li key={idx}>{step}</li>
                      ))}
                    </ol>
                  )}
                </div>
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}
