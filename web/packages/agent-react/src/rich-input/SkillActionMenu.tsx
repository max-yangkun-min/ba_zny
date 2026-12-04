import { Search, Sparkles } from "lucide-react"
import { useEffect, useState } from "react"
import { useBladeClient } from "../context"
import { skillDisplayName } from "../chat/lib/skill-name"
import type { ChatRenderMode } from "../chat/runtime/environment"
import { getSlashSuggestions } from "./lib/skill-suggestions"
import type { SkillSuggestionItem } from "./extensions/skill-mention"
import { InputActionSubmenu } from "./InputActionSubmenu"

export function SkillActionMenu({ open, onOpenChange, renderMode, onSelect, onManage, disabled, sessionId = null }: {
  open: boolean
  onOpenChange: (open: boolean) => void
  renderMode: ChatRenderMode
  onSelect: (skill: SkillSuggestionItem) => void
  onManage?: () => void
  sessionId?: string | null
  disabled?: boolean
}) {
  return <InputActionSubmenu label="技能" icon={<Sparkles size={16} aria-hidden="true" />} open={open} onOpenChange={onOpenChange} disabled={disabled}>
    <SkillPicker sessionId={sessionId} renderMode={renderMode} onSelect={onSelect} onManage={onManage} />
  </InputActionSubmenu>
}

function SkillPicker({ renderMode, onSelect, onManage, sessionId }: Pick<Parameters<typeof SkillActionMenu>[0], "renderMode" | "onSelect" | "onManage" | "sessionId">) {
  const client = useBladeClient()
  const [query, setQuery] = useState("")
  const [skills, setSkills] = useState<SkillSuggestionItem[] | null>(null)
  useEffect(() => {
    let active = true
    setSkills(null)
    getSlashSuggestions(query, { client, sessionId: sessionId ?? null, renderMode })
      .then((items) => { if (active) setSkills(items) })
      .catch(() => { if (active) setSkills([]) })
    return () => { active = false }
  }, [client, renderMode, query, sessionId])

  return <>
    <label className="m-1 flex items-center gap-2 rounded-lg bg-[hsl(var(--muted))] px-3 py-2">
      <Search size={14} aria-hidden="true" />
      <input aria-label="搜索技能" placeholder="搜索技能" value={query} onChange={(event) => setQuery(event.target.value)} className="min-w-0 flex-1 bg-transparent outline-none" />
    </label>
    <div className="max-h-60 overflow-y-auto">
      {skills === null ? <p className="px-3 py-2 text-[hsl(var(--muted-foreground))]">加载技能中…</p> : skills.length ? skills.map((skill) => skill.type === "skill" ? (
        <button key={skill.skillId} type="button" onClick={() => onSelect(skill)} className="flex w-full flex-col gap-1 rounded-lg px-3 py-2 text-left hover:bg-[hsl(var(--accent))] focus-visible:bg-[hsl(var(--accent))]">
          <span>{skillDisplayName(skill)}</span><span className="line-clamp-2 text-[11px] text-[hsl(var(--muted-foreground))]">{skill.description}</span>
        </button>
      ) : null) : <p className="px-3 py-2 text-[hsl(var(--muted-foreground))]">没有匹配的技能</p>}
    </div>
    {onManage ? <>
      <div className="my-1 border-t border-[hsl(var(--border))]" />
      <button type="button" onClick={onManage} className="w-full rounded-lg px-3 py-2 text-left hover:bg-[hsl(var(--accent))]">管理技能 →</button>
    </> : null}
  </>
}
