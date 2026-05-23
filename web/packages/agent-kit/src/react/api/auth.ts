import type { AuthResource } from "../../client/resources/auth"
import { getClient } from "./client"
export type * from "../../client/resources/auth"

const r = (): AuthResource => getClient().auth
export const getProviders = (...args: Parameters<AuthResource["getProviders"]>) => r().getProviders(...args)
export const getMe = (...args: Parameters<AuthResource["getMe"]>) => r().getMe(...args)
export const logout = (...args: Parameters<AuthResource["logout"]>) => r().logout(...args)
