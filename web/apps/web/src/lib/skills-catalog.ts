import type { StoreSkill } from "@/agent/api/resources/skills"

export type CatalogSource = "all" | "market" | "mine"

export function catalogSkills(skills: readonly StoreSkill[], source: CatalogSource) {
  if (source === "all") return skills
  return skills.filter((skill) =>
    source === "mine"
      ? skill.is_installed === true || skill.is_owner === true
      : skill.is_preset === true,
  )
}

export const SKILL_DRAFT_BLANK = "＿＿＿"
export const customizeSkillDraft = (skill: StoreSkill) =>
  `帮我基于技能「${skillName(skill)}」（${skill.id}）改一份我自己的版本：我想改成${SKILL_DRAFT_BLANK}。保存到我自己的技能里，不要发布到市场。`

export const skillName = (skill: StoreSkill) => skill.display_name || skill.name || skill.id
export const skillCategory = (skill: StoreSkill) => skill.category || "未分类"
export const skillOrigin = (skill: StoreSkill) =>
  skill.forked_from
    ? `基于「${skill.forked_from.display_name || skill.forked_from.id}」修改`
    : null
