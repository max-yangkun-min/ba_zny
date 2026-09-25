import { skillsApi } from "@/agent"
import { useSkillIdFilter } from "@/agent/hooks/use-skills"
import { visibleSkills } from "@blade-hq/agent-react/internal"
import { useRenderModeStore } from "@/stores/render-mode-store"
import { X } from "lucide-react"
import { type Dispatch, type SetStateAction, useEffect, useState } from "react"
import { LabelWithTip } from "./LabelWithTip"
import { normalizeSkillList, normalizeSkillSearchResults } from "./scenario-normalize"

/**
 * 常用语的技能选择：输入关键词搜索已安装技能，结果列表紧贴在输入框下方。
 *
 * 结果列表保持行内绝对定位，不改成 Popover：它所在的常用语弹窗是模态 Dialog，
 * 模态期间 Portal 出去的非模态弹层收不到滚轮事件，最多 8 条结果超过 max-h-40 时会滚不动。
 */
export function SkillPicker({
  selectedSkills,
  setSelectedSkills,
}: {
  selectedSkills: string[]
  setSelectedSkills: Dispatch<SetStateAction<string[]>>
}) {
  const filterSkillIds = useSkillIdFilter()
  const visibleSelectedSkills = filterSkillIds(selectedSkills)
  const renderMode = useRenderModeStore((state) => state.renderMode)
  const [skillQuery, setSkillQuery] = useState("")
  const [skillSearchLoading, setSkillSearchLoading] = useState(false)
  const [skillOptions, setSkillOptions] = useState<Array<{ skillId: string; displayName: string }>>([])

  useEffect(() => {
    const query = skillQuery.trim()
    if (!query) {
      setSkillOptions([])
      setSkillSearchLoading(false)
      return
    }
    let cancelled = false
    setSkillSearchLoading(true)
    setSkillOptions([])
    const timer = window.setTimeout(async () => {
      try {
        const results = await skillsApi.searchSkills(query, 8, undefined, renderMode === "developer")
        if (cancelled) return
        const normalized = normalizeSkillSearchResults(visibleSkills(results, renderMode)).filter(
          (item) => !selectedSkills.includes(item.skillId),
        )
        setSkillOptions(normalized)
      } catch {
        if (!cancelled) {
          setSkillOptions([])
        }
      } finally {
        if (!cancelled) {
          setSkillSearchLoading(false)
        }
      }
    }, 250)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [selectedSkills, skillQuery, renderMode])

  function addSkill(skillId: string) {
    const normalized = skillId.trim()
    if (!normalized) return
    setSelectedSkills((prev) => normalizeSkillList([...prev, normalized]))
    setSkillQuery("")
    setSkillOptions([])
  }

  function removeSkill(skillId: string) {
    setSelectedSkills((prev) => prev.filter((item) => item !== skillId))
  }

  return (
    <div className="flex flex-col gap-1.5">
      <LabelWithTip
        htmlFor="skill-search"
        label="常用语Skills"
        tip="输入关键词搜索已安装技能，点击即可加入。下方以标签组展示已选技能。"
      />
      <div className="rounded-lg border border-border bg-muted p-2">
        <input
          id="skill-search"
          className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground outline-none focus:ring-1 focus:ring-ring"
          value={skillQuery}
          onChange={(event) => setSkillQuery(event.target.value)}
          placeholder="搜索技能，如：Office文档 / SQL / 调试"
          onKeyDown={(event) => {
            if (event.key !== "Enter") return
            event.preventDefault()
            if (skillOptions.length > 0) {
              addSkill(skillOptions[0]?.skillId ?? "")
              return
            }
            addSkill(skillQuery)
          }}
        />

        <div className="relative">
          {(skillSearchLoading || skillOptions.length > 0) && (
            <div className="absolute left-0 right-0 top-1 z-20 max-h-40 overflow-auto rounded-md border border-border bg-background shadow-[var(--swf-shadow-overlay)]">
              {skillSearchLoading && (
                <p className="px-3 py-2 text-xs text-muted-foreground">搜索中...</p>
              )}
              {!skillSearchLoading &&
                skillOptions.map((item) => (
                  <button
                    key={item.skillId}
                    type="button"
                    className="flex w-full items-center justify-between px-3 py-2 text-left text-sm text-foreground hover:bg-accent"
                    onClick={() => addSkill(item.skillId)}
                  >
                    <span className="truncate">{item.skillId}</span>
                    {item.displayName ? (
                      <span className="ml-2 truncate text-xs text-muted-foreground">
                        {item.displayName}
                      </span>
                    ) : null}
                  </button>
                ))}
            </div>
          )}
        </div>

        <div className="mt-2 flex min-h-10 flex-wrap gap-2 rounded-md border border-border bg-background p-2">
          {visibleSelectedSkills.length === 0 ? (
            <span className="text-xs text-muted-foreground">暂无已选技能</span>
          ) : (
            visibleSelectedSkills.map((skillId) => (
              <span
                key={skillId}
                className="inline-flex items-center gap-1 rounded-full border border-border bg-accent px-2 py-1 text-xs text-foreground"
              >
                <span>{skillId}</span>
                <button
                  type="button"
                  className="rounded-full p-0.5 hover:bg-background"
                  onClick={() => removeSkill(skillId)}
                  aria-label={`移除 ${skillId}`}
                >
                  <X size={12} aria-hidden="true" />
                </button>
              </span>
            ))
          )}
        </div>
      </div>
    </div>
  )
}
