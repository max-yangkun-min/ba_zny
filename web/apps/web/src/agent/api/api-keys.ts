import { ApiKeysResource } from "./resources/api-keys"
import { getClient } from "./client"
export type * from "./resources/api-keys"
let inst: ApiKeysResource | null = null
const r = (): ApiKeysResource => {
  inst ??= new ApiKeysResource(getClient())
  return inst
}
export const listApiKeys = (...args: Parameters<ApiKeysResource["listApiKeys"]>) => r().listApiKeys(...args)
export const createApiKey = (...args: Parameters<ApiKeysResource["createApiKey"]>) => r().createApiKey(...args)
export const renameApiKey = (...args: Parameters<ApiKeysResource["renameApiKey"]>) => r().renameApiKey(...args)
export const deleteApiKey = (...args: Parameters<ApiKeysResource["deleteApiKey"]>) => r().deleteApiKey(...args)
