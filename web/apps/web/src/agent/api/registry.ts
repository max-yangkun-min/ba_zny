import { RegistryResource } from "./resources/registry"
import { getClient } from "./client"
export type * from "./resources/registry"
export { normalizeResource, REGISTRY_PREFIX } from "./resources/registry"

let inst: RegistryResource | null = null
const r = (): RegistryResource => {
  inst ??= new RegistryResource(getClient())
  return inst
}
export const createResourceApi = <T extends Record<string, unknown>>(apiType: string) =>
  r().createResourceApi<T>(apiType)
export const listSkillOrgs = (...args: Parameters<RegistryResource["listSkillOrgs"]>) => r().listSkillOrgs(...args)
export const publishSkill = (...args: Parameters<RegistryResource["publishSkill"]>) => r().publishSkill(...args)
export const databaseApi = new Proxy({} as RegistryResource["databaseApi"], {
  get: (_target, prop) => Reflect.get(r().databaseApi, prop),
})
export const toolApi = new Proxy({} as RegistryResource["toolApi"], {
  get: (_target, prop) => Reflect.get(r().toolApi, prop),
})
export const agentApi = new Proxy({} as RegistryResource["agentApi"], {
  get: (_target, prop) => Reflect.get(r().agentApi, prop),
})

export const knowledgeApi = new Proxy({} as RegistryResource["knowledgeApi"], {
  get: (_target, prop) => Reflect.get(r().knowledgeApi, prop),
})
