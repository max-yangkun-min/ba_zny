import { CheckCircle2, Search, Sparkles } from "lucide-react"
import { useMemo } from "react"
import { cn } from "../../../lib/utils"
import type { SkillInfo } from "../types"

interface Props {
  intent: string
  searchResults: SkillInfo[]
  selectedSkills: SkillInfo[]
  allSkillNames: string[]
  active: boolean
}

/** Stable pseudo-random size class for word cloud variety */
function sizeClass(name: string): string {
  const hash = name.split("").reduce((acc, c) => acc + c.charCodeAt(0), 0)
  const sizes = ["text-xs", "text-sm", "text-[15px]"]
  return sizes[hash % sizes.length]
}

function shortName(name: string | undefined | null): string {
  if (!name) {
    return ""
  }

  const idx = name.lastIndexOf("/")
  return idx >= 0 ? name.slice(idx + 1) : name
}

export function SkillDiscovery({
  intent,
  searchResults,
  selectedSkills,
  allSkillNames,
  active,
}: Props) {
  const searchNames = useMemo(
    () => new Set(searchResults.filter((s) => !!s.name).map((s) => s.name)),
    [searchResults],
  )
  const selectedNames = useMemo(
    () => new Set(selectedSkills.filter((s) => !!s.name).map((s) => s.name)),
    [selectedSkills],
  )

  const cloudItems = useMemo(() => {
    const validSearchResults = searchResults.filter((s) => !!s.name)
    const searchShortNames = new Set(validSearchResults.map((s) => shortName(s.name)))
    const bgItems = allSkillNames
      .filter((name) => !searchNames.has(name) && !searchShortNames.has(name))
      .map((name) => ({ name, key: `bg:${name}`, isSearch: false, isSelected: false }))
    const searchItems = validSearchResults.map((s) => ({
      name: shortName(s.name),
      key: `search:${s.name}`,
      isSearch: true,
      isSelected: selectedNames.has(s.name),
    }))

    const result = [...bgItems]
    for (let i = 0; i < searchItems.length; i++) {
      const insertAt = Math.round(((i + 1) / (searchItems.length + 1)) * result.length)
      result.splice(insertAt, 0, searchItems[i])
    }
    return result
  }, [allSkillNames, searchNames, searchResults, selectedNames])

  return (
    <div
      className={cn(
        "flex h-full flex-col gap-6 transition-opacity duration-500",
        active ? "opacity-100" : "pointer-events-none opacity-0",
      )}
    >
      <div className="flex shrink-0 max-w-md self-center flex-col items-center gap-2.5 rounded-2xl border border-[hsl(var(--primary)/0.4)] bg-[hsl(var(--primary)/0.08)] px-6 py-5 text-center shadow-lg shadow-[hsl(var(--primary)/0.1)]">
        <Sparkles size={20} className="text-[hsl(var(--primary))]" />
        <p className="break-words text-[15px] leading-relaxed text-[hsl(var(--foreground))]">
          {intent}
        </p>
      </div>

      <div className="flex min-h-0 flex-1 flex-wrap content-start items-start justify-center gap-x-4 gap-y-3 overflow-y-auto px-6 pb-6">
        {cloudItems.map((item) => {
          if (item.isSearch && item.isSelected) {
            return (
              <span
                key={item.key}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[hsl(var(--primary)/0.5)] bg-[hsl(var(--primary)/0.12)] px-3 py-1.5 text-[15px] font-medium text-[hsl(var(--primary))] shadow-md shadow-[hsl(var(--primary)/0.15)] transition-all duration-500"
              >
                <CheckCircle2 size={14} className="shrink-0" />
                {item.name}
              </span>
            )
          }

          if (item.isSearch) {
            return (
              <span
                key={item.key}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[hsl(var(--foreground)/0.3)] bg-[hsl(var(--foreground)/0.08)] px-3 py-1.5 text-[15px] font-medium text-[hsl(var(--foreground))] transition-all duration-500"
              >
                <Search size={14} className="shrink-0" />
                {item.name}
              </span>
            )
          }

          return (
            <span
              key={item.key}
              className={cn(
                "select-none font-medium text-[hsl(var(--foreground)/0.45)] transition-all duration-500",
                sizeClass(item.name),
              )}
            >
              {item.name}
            </span>
          )
        })}
      </div>
    </div>
  )
}
