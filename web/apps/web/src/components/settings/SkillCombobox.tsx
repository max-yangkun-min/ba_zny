import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import type { InstalledRegistrySkill } from "@blade-hq/agent-kit/react"
import { Check, ChevronsUpDown, Search } from "lucide-react"
import { useMemo, useState } from "react"

interface SkillComboboxProps {
  skills: InstalledRegistrySkill[]
  configuredSkillIds: Set<string>
  value: string
  onChange: (skillId: string) => void
}

interface SkillGroup {
  label: string
  hint: string
  items: InstalledRegistrySkill[]
}

export function SkillCombobox({
  skills,
  configuredSkillIds,
  value,
  onChange,
}: SkillComboboxProps) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState("")

  const selected = useMemo(
    () => skills.find((s) => s.id === value),
    [skills, value],
  )

  const groups: SkillGroup[] = useMemo(() => {
    const lc = query.trim().toLowerCase()
    const filtered = lc
      ? skills.filter(
          (s) => s.id.toLowerCase().includes(lc) || s.name.toLowerCase().includes(lc),
        )
      : skills
    const configured: InstalledRegistrySkill[] = []
    const unconfigured: InstalledRegistrySkill[] = []
    for (const skill of filtered) {
      if (configuredSkillIds.has(skill.id)) configured.push(skill)
      else unconfigured.push(skill)
    }
    return [
      {
        label: `已配置（${configured.length}）`,
        hint: "已经配过环境变量",
        items: configured,
      },
      {
        label: `未配置（${unconfigured.length}）`,
        hint: "还没有环境变量",
        items: unconfigured,
      },
    ]
  }, [skills, configuredSkillIds, query])

  const handlePick = (id: string) => {
    onChange(id)
    setOpen(false)
    setQuery("")
  }

  const triggerLabel = selected
    ? selected.name || selected.id
    : "选择技能…"

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="flex w-full items-center justify-between gap-2 rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-2 py-1.5 text-left text-xs text-[hsl(var(--foreground))] outline-none hover:border-[hsl(var(--ring))] focus:border-[hsl(var(--ring))]"
        >
          <span className={`truncate ${selected ? "" : "text-[hsl(var(--muted-foreground))]"}`}>
            {triggerLabel}
          </span>
          <ChevronsUpDown size={12} className="shrink-0 text-[hsl(var(--muted-foreground))]" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        sideOffset={4}
        className="w-[var(--radix-popover-trigger-width)] min-w-[260px] p-0"
      >
        <div className="flex items-center gap-1.5 border-b border-[hsl(var(--border))] px-2.5 py-2">
          <Search size={12} className="shrink-0 text-[hsl(var(--muted-foreground))]" />
          <input
            type="text"
            value={query}
            placeholder="搜索技能名"
            onChange={(e) => setQuery(e.target.value)}
            className="w-full bg-transparent text-xs text-[hsl(var(--foreground))] placeholder:text-[hsl(var(--muted-foreground))] focus:outline-none"
          />
        </div>
        <div className="max-h-72 overflow-y-auto py-1">
          {groups.every((g) => g.items.length === 0) ? (
            <div className="px-3 py-6 text-center text-xs text-[hsl(var(--muted-foreground))]">
              没有匹配的技能
            </div>
          ) : (
            groups.map((group) =>
              group.items.length === 0 ? null : (
                <div key={group.label} className="py-1">
                  <div className="px-3 pb-1 text-[10px] uppercase tracking-wide text-[hsl(var(--muted-foreground))]">
                    {group.label}
                  </div>
                  {group.items.map((skill) => {
                    const isSelected = skill.id === value
                    const description = skill.description?.trim() || ""
                    return (
                      <button
                        type="button"
                        key={skill.id}
                        onClick={() => handlePick(skill.id)}
                        title={description}
                        className={`flex w-full items-start gap-2 px-3 py-1.5 text-left text-xs transition-colors hover:bg-[hsl(var(--accent))] ${
                          isSelected ? "bg-[hsl(var(--accent))/0.6]" : ""
                        }`}
                      >
                        <Check
                          size={12}
                          className={`mt-0.5 shrink-0 ${
                            isSelected
                              ? "text-[hsl(var(--foreground))]"
                              : "text-transparent"
                          }`}
                        />
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-[hsl(var(--foreground))]">
                            {skill.name || skill.id}
                          </div>
                          {description && (
                            <div className="truncate text-[10px] text-[hsl(var(--muted-foreground))]">
                              {description}
                            </div>
                          )}
                        </div>
                      </button>
                    )
                  })}
                </div>
              ),
            )
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}
