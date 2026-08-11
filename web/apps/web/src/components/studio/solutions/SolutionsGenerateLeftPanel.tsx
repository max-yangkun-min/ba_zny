import {
  sessionsApi,
  skillDisplayName,
  skillsApi,
  type SkillSearchResult,
  useSessionStore,
} from "@/agent"
import { useQuery } from "@tanstack/react-query"
import {
  ChevronDown,
  ChevronRight,
  FileText,
  Loader2,
  Search,
  Plus,
  Code,
} from "lucide-react"
import { useState, useMemo } from "react"
import { useLocation } from "wouter"

interface SkillsLeftPanelProps {
  selectedSkill: string | null
  onSelectSkill: (skillName: string) => void
  onCreateSkill: () => void
}

// 列表接口（SkillSummary）和搜索接口（SkillSearchResult）都往这里塞，取两者
// 共有的最小字段，避免其中一侧多出必填字段就编译不过。
type SkillListItem = Pick<SkillSearchResult, "skill_id" | "display_name">

function skillLabel(skill: SkillListItem) {
  return skillDisplayName(skill)
}

export function SkillsLeftPanel({ selectedSkill, onSelectSkill, onCreateSkill }: SkillsLeftPanelProps) {
  const [, setLocation] = useLocation()
  const [searchQuery, setSearchQuery] = useState("")
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(new Set())
  const [creatingSkill, setCreatingSkill] = useState<string | null>(null)

  // Fetch all skills
  const { data: allSkills, isLoading: isLoadingAll } = useQuery({
    queryKey: ["skills-list"],
    queryFn: () => skillsApi.listSkills(),
  })

  // Search skills when query is not empty
  const { data: searchResults, isLoading: isSearching } = useQuery({
    queryKey: ["skills-search", searchQuery],
    queryFn: () => skillsApi.searchSkills(searchQuery, 20),
    enabled: searchQuery.trim().length > 0,
  })

  // Use search results if searching, otherwise use all skills
  const skills = searchQuery.trim() ? searchResults : allSkills

  // Group skills by org (extract from skill_id like "daily/skill_name" -> "daily")
  const groupedSkills = useMemo(() => {
    if (!skills) return []
    const groups: Record<string, SkillListItem[]> = {}
    for (const skill of skills) {
      const parts = skill.skill_id.split("/")
      const org = parts.length > 1 ? parts[0] : "default"
      if (!groups[org]) groups[org] = []
      groups[org].push(skill)
    }
    return Object.entries(groups).map(([org, items]) => ({ org, skills: items }))
  }, [skills])

  // Auto-expand groups when searching
  useMemo(() => {
    if (searchQuery.trim() && groupedSkills.length > 0) {
      setExpandedGroups(new Set(groupedSkills.map((g) => g.org)))
    }
  }, [searchQuery, groupedSkills])

  const toggleGroup = (org: string) => {
    setExpandedGroups((prev) => {
      const next = new Set(prev)
      if (next.has(org)) {
        next.delete(org)
      } else {
        next.add(org)
      }
      return next
    })
  }

  const handleDevelopSkill = async (skill: SkillListItem, e: React.MouseEvent) => {
    e.stopPropagation()
    if (creatingSkill) return

    const skillId = skill.skill_id
    setCreatingSkill(skillId)
    try {
      // Create a new session
      const response = await sessionsApi.createSessionWithRequest({
        intent: `Solution Dev: ${skillLabel(skill)}`,
        solution_id: "solution_generate",
      })
      const sessionId = response.session_id
      const now = new Date().toISOString()
      useSessionStore.getState().registerCreatedSession({
        id: sessionId,
        intent: `Solution Dev: ${skillLabel(skill)}`,
        status: "created",
        created_at: now,
        updated_at: now,
        solution_id: "solution_generate",
      })

      setLocation(`/sol/solution_generate/sess/${encodeURIComponent(sessionId)}`)
    } catch (error) {
      console.error("Failed to create solution development session:", error)
      alert("创建开发会话失败")
    } finally {
      setCreatingSkill(null)
    }
  }

  const isLoading = isLoadingAll || isSearching

  return (
    <div className="flex h-full flex-col bg-[hsl(var(--background))] border-r border-[hsl(var(--border))]">
      {/* Search Box */}
      <div className="p-3 border-b border-[hsl(var(--border))]">
        <div className="relative">
          <Search
            className="absolute left-3 top-1/2 -translate-y-1/2 text-[hsl(var(--muted-foreground))]"
            size={14}
          />
          <input
            type="text"
            placeholder="搜索Solution..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="w-full pl-9 pr-3 py-2 rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] text-sm text-[hsl(var(--foreground))] placeholder-[hsl(var(--muted-foreground))] focus:outline-none focus:ring-1 focus:ring-[hsl(var(--studio-primary))]"
          />
          {isLoading && (
            <Loader2
              className="absolute right-3 top-1/2 -translate-y-1/2 animate-spin text-[hsl(var(--muted-foreground))]"
              size={14}
            />
          )}
        </div>
      </div>

      {/* Skills List */}
      <div className="flex-1 overflow-y-auto">
        {/* Section Header */}
        <div className="flex items-center justify-between px-3 py-2">
          <span className="text-xs font-medium text-[hsl(var(--muted-foreground))] uppercase tracking-wide">
            Solution列表
          </span>
          <button
            type="button"
            onClick={onCreateSkill}
            className="p-1 rounded hover:bg-[hsl(var(--accent))] text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))] transition-colors"
            title="新建Solution"
          >
            <Plus size={14} />
          </button>
        </div>

        {/* Skill Groups */}
        <div className="px-2">
          {groupedSkills.map((group) => (
            <div key={group.org} className="mb-1">
              {/* Group Header */}
              <button
                type="button"
                onClick={() => toggleGroup(group.org)}
                className="flex w-full items-center gap-1 px-2 py-1.5 rounded hover:bg-[hsl(var(--accent))] text-left transition-colors"
              >
                {expandedGroups.has(group.org) ? (
                  <ChevronDown size={14} className="text-[hsl(var(--muted-foreground))]" />
                ) : (
                  <ChevronRight size={14} className="text-[hsl(var(--muted-foreground))]" />
                )}
                <span className="text-sm font-medium text-[hsl(var(--foreground))]">{group.org}</span>
                <span className="ml-auto text-xs text-[hsl(var(--muted-foreground))]">
                  {group.skills.length}
                </span>
              </button>

              {/* Skills in Group */}
              {expandedGroups.has(group.org) && (
                <div className="ml-4 space-y-0.5">
                  {group.skills.map((skill) => {
                    const displayName = skillLabel(skill)
                    const isSelected = selectedSkill === skill.skill_id
                    const isCreating = creatingSkill === skill.skill_id
                    return (
                      <div
                        key={skill.skill_id}
                        className={`group flex w-full items-center gap-2 px-2 py-1.5 rounded text-left transition-colors ${
                          isSelected
                            ? "bg-[hsl(var(--studio-primary))] text-[hsl(var(--studio-primary-fg))]"
                            : "hover:bg-[hsl(var(--accent))] text-[hsl(var(--foreground))]"
                        }`}
                      >
                        <button
                          type="button"
                          onClick={() => onSelectSkill(skill.skill_id)}
                          className="flex flex-1 items-center gap-2 min-w-0"
                        >
                          <FileText size={14} className={isSelected ? "" : "text-[hsl(var(--muted-foreground))]"} />
                          <span className="text-sm truncate">{displayName}</span>
                        </button>
                        <button
                          type="button"
                          onClick={(e) => handleDevelopSkill(skill, e)}
                          disabled={isCreating}
                          className={`shrink-0 px-1.5 py-0.5 rounded text-xs font-medium transition-all ${
                            isCreating
                              ? "opacity-100 bg-[hsl(var(--studio-primary))] text-[hsl(var(--studio-primary-fg))]"
                              : "opacity-0 group-hover:opacity-100 bg-emerald-500/20 text-emerald-400 hover:bg-emerald-500/30"
                          }`}
                          title="基于此Solution创建开发会话"
                        >
                          {isCreating ? (
                            <Loader2 size={12} className="animate-spin" />
                          ) : (
                            <span className="flex items-center gap-1">
                              <Code size={12} />
                              开发
                            </span>
                          )}
                        </button>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          ))}

          {groupedSkills.length === 0 && !isLoading && (
            <div className="px-3 py-4 text-center text-sm text-[hsl(var(--muted-foreground))]">
              {searchQuery.trim() ? "未找到匹配的Solution" : "暂无Solution"}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
