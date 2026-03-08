import { useEffect, useRef } from "react"
import type { SkillSummary } from "../../schemas/skill"

interface Props {
  skills: SkillSummary[]
  query: string
  selectedIndex: number
  onSelect: (skill: SkillSummary) => void
}

export function SlashCommandMenu({ skills, query, selectedIndex, onSelect }: Props) {
  const listRef = useRef<HTMLDivElement>(null)

  const filtered = skills.filter((s) => {
    const q = query.toLowerCase()
    return s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q)
  })

  useEffect(() => {
    const el = listRef.current?.children[selectedIndex] as HTMLElement | undefined
    el?.scrollIntoView({ block: "nearest" })
  }, [selectedIndex])

  if (filtered.length === 0) return null

  return (
    <div
      ref={listRef}
      className="absolute bottom-full left-0 right-0 z-50 mb-1 max-h-64 overflow-y-auto rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--popover))] p-1 shadow-lg"
    >
      {filtered.map((skill, i) => (
        <button
          key={skill.name}
          type="button"
          onMouseDown={(e) => {
            e.preventDefault()
            onSelect(skill)
          }}
          className={`flex w-full flex-col gap-0.5 rounded-lg px-3 py-2 text-left transition-colors ${
            i === selectedIndex
              ? "bg-[hsl(var(--accent))] text-[hsl(var(--accent-foreground))]"
              : "text-[hsl(var(--popover-foreground))] hover:bg-[hsl(var(--accent))]"
          }`}
        >
          <span className="text-sm font-medium">/{skill.name}</span>
          <span className="line-clamp-1 text-xs text-[hsl(var(--muted-foreground))]">
            {skill.description}
          </span>
        </button>
      ))}
    </div>
  )
}

export function filterSkills(skills: SkillSummary[], query: string): SkillSummary[] {
  const q = query.toLowerCase()
  return skills.filter(
    (s) => s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q),
  )
}
