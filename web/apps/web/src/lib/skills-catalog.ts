import type { StoreSkill } from "@/agent/api/resources/skills"

export type CatalogSource = "all" | "market" | "mine"

export function catalogSkills(skills: readonly StoreSkill[], source: CatalogSource) {
  if (source === "all") return skills
  return skills.filter((skill) =>
    source === "mine" ? skill.is_owner === true && skill.is_preset !== true : skill.is_preset === true,
  )
}

export const SKILL_DRAFT_BLANK = "＿＿＿"
export const customizeSkillDraft = (skill: StoreSkill) =>
  `帮我基于技能「${skillName(skill)}」（${skill.id}）改一份我自己的版本：我想改成${SKILL_DRAFT_BLANK}。保存到我自己的技能里，不要发布到市场。`

type RankingMetric = "recent_call_count" | "install_count"

export function rankCatalogSkills(skills: readonly StoreSkill[], metric: RankingMetric) {
  const tieMetric = metric === "recent_call_count" ? "install_count" : "recent_call_count"
  return [...skills]
    .sort((a, b) => {
      const score =
        (b[metric] ?? 0) - (a[metric] ?? 0) || (b[tieMetric] ?? 0) - (a[tieMetric] ?? 0)
      if (score) return score
      if (a.id === b.id) return 0
      return a.id < b.id ? -1 : 1
    })
    .slice(0, 5)
}

export const skillName = (skill: StoreSkill) => skill.display_name || skill.name || skill.id
export const skillCategory = (skill: StoreSkill) => skill.category || "未分类"
export const skillOrigin = (skill: StoreSkill) =>
  skill.forked_from
    ? `基于「${skill.forked_from.display_name || skill.forked_from.id}」修改`
    : null
