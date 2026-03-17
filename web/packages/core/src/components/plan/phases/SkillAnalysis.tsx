import { BookOpen, Link2 } from "lucide-react"
import { cn } from "../../../lib/utils"
import type { SkillInfo } from "../types"

interface Props {
  skills: SkillInfo[]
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

function shortName(name: string): string {
  const idx = name.lastIndexOf("/")
  return idx >= 0 ? name.slice(idx + 1) : name
}

export function SkillAnalysis({ skills, active }: Props) {
  return (
    <div
      className={cn(
        "transition-opacity duration-500",
        active ? "opacity-100" : "pointer-events-none opacity-0",
      )}
    >
      <div className="columns-2 gap-4">
        {skills.map((skill) => {
          const steps = skill.content ? extractSteps(skill.content) : []
          return (
            <div
              key={skill.name}
              className="mb-4 break-inside-avoid overflow-hidden rounded-xl border border-[hsl(var(--primary)/0.4)] bg-[hsl(var(--card))] shadow-lg shadow-[hsl(var(--primary)/0.05)] transition-all duration-500"
            >
              <div className="flex items-center gap-2 px-4 py-3">
                <BookOpen size={15} className="shrink-0 text-[hsl(var(--primary))]" />
                <span className="min-w-0 truncate text-[15px] font-semibold text-[hsl(var(--foreground))]">
                  {shortName(skill.name)}
                </span>
              </div>

              <div className="border-t border-[hsl(var(--border)/0.5)] px-4 py-2.5">
                <p className="text-sm leading-relaxed text-[hsl(var(--muted-foreground))]">
                  {skill.description}
                </p>
              </div>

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
          )
        })}
      </div>
    </div>
  )
}
