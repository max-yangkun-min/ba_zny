import type { AppDevTemplatesResource } from "../../client/resources/app-dev-templates"
import { getClient } from "./client"

export type * from "../../client/resources/app-dev-templates"

const resource = (): AppDevTemplatesResource => getClient().appDevTemplates

export const list = (...args: Parameters<AppDevTemplatesResource["list"]>) =>
  resource().list(...args)

export const get = (...args: Parameters<AppDevTemplatesResource["get"]>) =>
  resource().get(...args)

export const getMediaUrl = (...args: Parameters<AppDevTemplatesResource["getMediaUrl"]>) =>
  resource().getMediaUrl(...args)
