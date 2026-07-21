import { type } from "arktype"

export const PartnerSkillName = type("/^[a-z0-9-]+\\/[a-z0-9-]+$/")
export type PartnerSkillName = typeof PartnerSkillName.infer
export const SessionSkillName = PartnerSkillName
export type SessionSkillName = PartnerSkillName

export const PartnerSkillFile = type({
  path: "string > 0",
  content: "string",
})
export type PartnerSkillFile = typeof PartnerSkillFile.infer
export const SessionSkillFile = PartnerSkillFile
export type SessionSkillFile = PartnerSkillFile

export const PartnerSkillInstallPayload = type({
  name: PartnerSkillName,
  files: PartnerSkillFile.array().atLeastLength(1),
})
export type PartnerSkillInstallPayload = typeof PartnerSkillInstallPayload.infer
export const SessionSkillUploadPayload = PartnerSkillInstallPayload
export type SessionSkillUploadPayload = PartnerSkillInstallPayload

export const PartnerSkillInstallResult = type({
  name: PartnerSkillName,
  skill_dir: "string",
  file_count: "number.integer >= 0",
  overwritten: "boolean",
})
export type PartnerSkillInstallResult = typeof PartnerSkillInstallResult.infer
export const SessionSkillUploadResult = PartnerSkillInstallResult
export type SessionSkillUploadResult = PartnerSkillInstallResult

export function parseSessionSkillUploadPayload(payload: unknown): SessionSkillUploadPayload {
  const parsed = SessionSkillUploadPayload.assert(payload)

  if (!parsed.files.some((file) => file.path === "SKILL.md")) {
    throw new Error("session skill upload payload must include SKILL.md")
  }

  return parsed
}

export function parsePartnerSkillInstallPayload(payload: unknown): PartnerSkillInstallPayload {
  return parseSessionSkillUploadPayload(payload)
}
