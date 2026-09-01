import { AppDevTemplatesResource } from "./resources/app-dev-templates"
import { getClient } from "./client"

export type * from "./resources/app-dev-templates"
export { encodePathSegments } from "./resources/app-dev-templates"

let inst: AppDevTemplatesResource | null = null
const resource = (): AppDevTemplatesResource => {
  inst ??= new AppDevTemplatesResource(getClient())
  return inst
}

export const list = (...args: Parameters<AppDevTemplatesResource["list"]>) =>
  resource().list(...args)

export const get = (...args: Parameters<AppDevTemplatesResource["get"]>) =>
  resource().get(...args)

export const getMediaUrl = (...args: Parameters<AppDevTemplatesResource["getMediaUrl"]>) =>
  resource().getMediaUrl(...args)
