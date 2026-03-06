import type { SkillDetail, SkillSummary } from "../schemas/skill"
import { apiFetch } from "./client"

export async function listSkills(): Promise<SkillSummary[]> {
  return apiFetch("/api/skills")
}

export async function getSkill(skillName: string): Promise<SkillDetail> {
  return apiFetch(`/api/skills/${encodeURIComponent(skillName)}`)
}
