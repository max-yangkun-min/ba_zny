import type { ApiKeysResource } from "../../client/resources/api-keys"
import { getClient } from "./client"
export type * from "../../client/resources/api-keys"
const r = (): ApiKeysResource => getClient().apiKeys
export const listApiKeys = (...args: Parameters<ApiKeysResource["listApiKeys"]>) => r().listApiKeys(...args)
export const createApiKey = (...args: Parameters<ApiKeysResource["createApiKey"]>) => r().createApiKey(...args)
export const renameApiKey = (...args: Parameters<ApiKeysResource["renameApiKey"]>) => r().renameApiKey(...args)
export const deleteApiKey = (...args: Parameters<ApiKeysResource["deleteApiKey"]>) => r().deleteApiKey(...args)
