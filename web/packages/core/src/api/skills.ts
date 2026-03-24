import type { SkillDetail, SkillSummary } from "../schemas/skill"
import { apiFetch } from "./client"

export async function listSkills(init?: RequestInit): Promise<SkillSummary[]> {
  return apiFetch("/api/skills", init)
}

export async function getSkill(skillName: string, init?: RequestInit): Promise<SkillDetail> {
  return apiFetch(`/api/skills/${encodeURIComponent(skillName)}`, init)
}
