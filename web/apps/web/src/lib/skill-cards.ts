export interface SkillCardModel {
  id: string
  name: string
  description: string
  /** 来源徽章：组织显示名、"能力中心"或"本地"。 */
  source: string
  local: boolean
}

/**
 * 合并能力中心已安装与本地技能。hub 条目先展示（中文名和来源更全）；
 * 同 id 的本地条目不另立卡片，而是把已有卡片标成 local——发送指令时
 * 本地优先直接使用，与 `/` 菜单（skill-suggestions）的判定保持一致，
 * 不允许两个入口对同一技能生成不同指令。
 */
export function mergeSkillCards(
  installed: Array<{
    id?: string | null
    name?: string | null
    display_name?: string | null
    description?: string | null
    org_display_name?: string | null
  }>,
  local: Array<{ skill_id: string; display_name: string; description: string }>,
): SkillCardModel[] {
  const result: SkillCardModel[] = []
  const byId = new Map<string, SkillCardModel>()
  for (const skill of installed) {
    // 老版本 bh 的条目可能没有 id，只有 name——不能丢，退回用 name 当 id。
    const id = skill.id || skill.name || ""
    if (!id || byId.has(id)) continue
    const card: SkillCardModel = {
      id,
      name: skill.display_name || skill.name || id,
      description: skill.description ?? "",
      source: skill.org_display_name || (id.includes("/") ? id.split("/")[0] : "能力中心"),
      local: false,
    }
    byId.set(id, card)
    result.push(card)
  }
  for (const skill of local) {
    if (!skill.skill_id) continue
    const existing = byId.get(skill.skill_id)
    if (existing) {
      existing.local = true
      continue
    }
    const card: SkillCardModel = {
      id: skill.skill_id,
      name: skill.display_name || skill.skill_id,
      description: skill.description ?? "",
      source: "本地",
      local: true,
    }
    byId.set(skill.skill_id, card)
    result.push(card)
  }
  return result
}
