import { type } from "arktype"

export const PartnerSkillName = type("/^[a-z0-9-]+____[a-z0-9-]+$/")
export type PartnerSkillName = typeof PartnerSkillName.infer

export const PartnerSkillFile = type({
  path: "string > 0",
  content: "string",
})
export type PartnerSkillFile = typeof PartnerSkillFile.infer

export const PartnerSkillInstallPayload = type({
  name: PartnerSkillName,
  files: PartnerSkillFile.array().atLeastLength(1),
})
export type PartnerSkillInstallPayload = typeof PartnerSkillInstallPayload.infer

export const PartnerSkillInstallResult = type({
  name: PartnerSkillName,
  skill_dir: "string",
  file_count: "number.integer >= 0",
  overwritten: "boolean",
})
export type PartnerSkillInstallResult = typeof PartnerSkillInstallResult.infer

export function parsePartnerSkillInstallPayload(payload: unknown): PartnerSkillInstallPayload {
  const parsed = PartnerSkillInstallPayload.assert(payload)

  if (!parsed.files.some((file) => file.path === "SKILL.md")) {
    throw new Error("installSkill payload must include SKILL.md")
  }

  return parsed
}
