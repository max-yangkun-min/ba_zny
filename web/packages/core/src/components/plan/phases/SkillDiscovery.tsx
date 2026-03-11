import { CheckCircle2, Search, Sparkles } from "lucide-react"
import { useMemo } from "react"
import { cn } from "../../../lib/utils"
import type { SkillInfo } from "../types"

type DiscoverStep = "pool" | "search" | "select"

interface Props {
  intent: string
  searchResults: SkillInfo[]
  selectedSkills: SkillInfo[]
  allSkillNames: string[]
  /** Current sub-step within discovering phase */
  discoverStep: DiscoverStep
  /** How many search results are highlighted */
  visibleSearchResults: number
  /** How many selected skills are highlighted */
  visibleSelections: number
  active: boolean
}

/** Stable pseudo-random size class for word cloud variety */
function sizeClass(name: string): string {
  const hash = name.split("").reduce((acc, c) => acc + c.charCodeAt(0), 0)
  const sizes = ["text-xs", "text-sm", "text-[15px]"]
  return sizes[hash % sizes.length]
}

export function SkillDiscovery({
  intent,
  searchResults,
  selectedSkills,
  allSkillNames,
  discoverStep,
  visibleSearchResults,
  visibleSelections,
  active,
}: Props) {
  const searchNames = useMemo(() => new Set(searchResults.map((s) => s.name)), [searchResults])
  const selectedNames = useMemo(() => new Set(selectedSkills.map((s) => s.name)), [selectedSkills])

  /** Extract the short name from a potentially path-prefixed name like "agent_env/IT环境开通" */
  const shortName = (name: string) => {
    const idx = name.lastIndexOf("/")
    return idx >= 0 ? name.slice(idx + 1) : name
  }

  // Search result index map for animation delay (keyed by short name)
  const searchIndexMap = useMemo(() => {
    const map = new Map<string, number>()
    searchResults.forEach((s, i) => map.set(shortName(s.name), i))
    return map
  }, [searchResults])

  // Selected skill index map for animation delay (keyed by short name)
  const selectedIndexMap = useMemo(() => {
    const map = new Map<string, number>()
    selectedSkills.forEach((s, i) => map.set(shortName(s.name), i))
    return map
  }, [selectedSkills])

  // Merge: background skills + search results, interleaved
  const cloudItems = useMemo(() => {
    // Build a set of short names from search results for dedup against allSkillNames
    const searchShortNames = new Set(searchResults.map((s) => shortName(s.name)))
    const bgItems = allSkillNames
      .filter((name) => !searchNames.has(name) && !searchShortNames.has(name))
      .map((name) => ({ name, key: `bg:${name}`, isSearch: false, isSelected: false }))
    const searchItems = searchResults.map((s) => ({
      name: shortName(s.name),
      key: `search:${s.name}`,
      isSearch: true,
      isSelected: selectedNames.has(s.name),
    }))

    // Interleave search skills into the cloud at roughly even intervals
    const result = [...bgItems]
    for (let i = 0; i < searchItems.length; i++) {
      const insertAt = Math.round(((i + 1) / (searchItems.length + 1)) * result.length)
      result.splice(insertAt, 0, searchItems[i])
    }
    return result
  }, [allSkillNames, searchNames, selectedNames, searchResults])

  return (
    <div
      className={cn(
        "flex flex-col items-center gap-6 transition-opacity duration-500",
        active ? "opacity-100" : "pointer-events-none opacity-0",
      )}
    >
      {/* Word cloud */}
      <div className="flex max-h-[260px] flex-wrap items-center justify-center gap-x-4 gap-y-3 overflow-y-auto px-6 py-6">
        {cloudItems.map((item) => {
          // Determine visual state based on current step
          if (item.isSearch) {
            const searchIdx = searchIndexMap.get(item.name) ?? 0
            const selectedIdx = selectedIndexMap.get(item.name) ?? -1

            // In "select" step: selected skills get primary highlight, search-only get medium
            if (discoverStep === "select") {
              if (item.isSelected && selectedIdx < visibleSelections) {
                // Selected — primary color with check icon
                return (
                  <span
                    key={item.key}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-[hsl(var(--primary)/0.5)] bg-[hsl(var(--primary)/0.12)] px-3 py-1.5 text-[15px] font-medium text-[hsl(var(--primary))] shadow-md shadow-[hsl(var(--primary)/0.15)] transition-all duration-500"
                    style={{ transitionDelay: `${selectedIdx * 150}ms` }}
                  >
                    <CheckCircle2 size={14} className="shrink-0" />
                    {item.name}
                  </span>
                )
              }
              // Search-only (not selected) — keep same style as search step, slightly dimmed
              return (
                <span
                  key={item.key}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[hsl(var(--foreground)/0.2)] bg-[hsl(var(--foreground)/0.05)] px-3 py-1.5 text-[15px] font-medium text-[hsl(var(--foreground)/0.5)] transition-all duration-500"
                >
                  <Search size={14} className="shrink-0 opacity-40" />
                  {item.name}
                </span>
              )
            }

            // In "search" step: highlight search results one by one
            if (discoverStep === "search" && searchIdx < visibleSearchResults) {
              return (
                <span
                  key={item.key}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[hsl(var(--foreground)/0.3)] bg-[hsl(var(--foreground)/0.08)] px-3 py-1.5 text-[15px] font-medium text-[hsl(var(--foreground))] transition-all duration-500"
                  style={{ transitionDelay: `${searchIdx * 150}ms` }}
                >
                  <Search size={14} className="shrink-0" />
                  {item.name}
                </span>
              )
            }

            // Not yet highlighted — show as background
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
          }

          // Background skill (not in search results)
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

      {/* Intent card */}
      <div className="flex max-w-md flex-col items-center gap-2.5 rounded-2xl border border-[hsl(var(--primary)/0.4)] bg-[hsl(var(--primary)/0.08)] px-6 py-5 text-center shadow-lg shadow-[hsl(var(--primary)/0.1)]">
        <Sparkles size={20} className="text-[hsl(var(--primary))]" />
        <p className="break-words text-[15px] leading-relaxed text-[hsl(var(--foreground))]">
          {intent}
        </p>
      </div>
    </div>
  )
}
