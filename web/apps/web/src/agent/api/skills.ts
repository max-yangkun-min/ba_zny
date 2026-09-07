import { SkillsResource } from "./resources/skills"
import { getClient } from "./client"
export type * from "./resources/skills"

let inst: SkillsResource | null = null
const r = (): SkillsResource => {
  inst ??= new SkillsResource(getClient())
  return inst
}
export const listSkills = (...args: Parameters<SkillsResource["listSkills"]>) => r().listSkills(...args)
export const listInstalledRegistrySkills = (...args: Parameters<SkillsResource["listInstalledRegistrySkills"]>) =>
  r().listInstalledRegistrySkills(...args)
export const listStoreSkills = (...args: Parameters<SkillsResource["listStoreSkills"]>) =>
  r().listStoreSkills(...args)
export const installStoreSkill = (...args: Parameters<SkillsResource["installStoreSkill"]>) =>
  r().installStoreSkill(...args)
export const listSessionWorkflows = (...args: Parameters<SkillsResource["listSessionWorkflows"]>) => r().listSessionWorkflows(...args)
export const listSessionPlugins = (...args: Parameters<SkillsResource["listSessionPlugins"]>) => r().listSessionPlugins(...args)
export const setSessionPluginActivation = (...args: Parameters<SkillsResource["setSessionPluginActivation"]>) => r().setSessionPluginActivation(...args)
export const listWorkflows = (...args: Parameters<SkillsResource["listWorkflows"]>) => r().listWorkflows(...args)
export const listSessionSkills = (...args: Parameters<SkillsResource["listSessionSkills"]>) => r().listSessionSkills(...args)
export const resyncSkills = (...args: Parameters<SkillsResource["resyncSkills"]>) => r().resyncSkills(...args)
export const searchSkills = (...args: Parameters<SkillsResource["searchSkills"]>) => r().searchSkills(...args)
export const getSkillStats = (...args: Parameters<SkillsResource["getSkillStats"]>) => r().getSkillStats(...args)
export const getGlobalSkillStats = (...args: Parameters<SkillsResource["getGlobalSkillStats"]>) => r().getGlobalSkillStats(...args)
export const getSkill = (...args: Parameters<SkillsResource["getSkill"]>) => r().getSkill(...args)
export const uploadSessionSkill = (...args: Parameters<SkillsResource["uploadSessionSkill"]>) => r().uploadSessionSkill(...args)
export const installPartnerSkill = (...args: Parameters<SkillsResource["installPartnerSkill"]>) => r().installPartnerSkill(...args)
