type SkillDisplayTarget = {
  skill_id?: string | null
  display_name?: string | null
  skillId?: string | null
  displayName?: string | null
}

/** 技能的展示名：有业务名用业务名，否则用技能 id。 */
export function skillDisplayName(skill: SkillDisplayTarget): string {
  const displayName = (skill.display_name ?? skill.displayName ?? "").trim()
  if (displayName) {
    return displayName
  }
  return (skill.skill_id ?? skill.skillId ?? "").trim()
}
