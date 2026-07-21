import type { AuthResource } from "@blade-hq/agent-client"
import { getClient } from "./client"
export type { AuthResource, ProvidersResponse, UserInfo } from "@blade-hq/agent-client"

const r = (): AuthResource => getClient().auth
export const getProviders = (...args: Parameters<AuthResource["getProviders"]>) => r().getProviders(...args)
export const getMe = (...args: Parameters<AuthResource["getMe"]>) => r().getMe(...args)
export const logout = (...args: Parameters<AuthResource["logout"]>) => r().logout(...args)
