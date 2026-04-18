import type {
  PartnerSkillInstallPayload,
  PartnerSkillInstallResult,
} from "../schemas/partner-skill"
import { apiFetch } from "./client"

export async function installPartnerSkill(
  sessionId: string,
  payload: PartnerSkillInstallPayload,
  init?: RequestInit,
): Promise<PartnerSkillInstallResult> {
  return apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/skills/install`, {
    method: "POST",
    body: JSON.stringify(payload),
    ...init,
  })
}
