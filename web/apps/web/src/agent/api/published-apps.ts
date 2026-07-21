import { PublishedAppsResource } from "./resources/published-apps"
import { getClient } from "./client"

export type * from "./resources/published-apps"
export type * from "../schemas/published-apps"

let inst: PublishedAppsResource | null = null
const r = (): PublishedAppsResource => {
  inst ??= new PublishedAppsResource(getClient())
  return inst
}

export const listPublishedApps = (
  ...args: Parameters<PublishedAppsResource["listPublishedApps"]>
) => r().listPublishedApps(...args)

export const unpublishApp = (...args: Parameters<PublishedAppsResource["unpublishApp"]>) =>
  r().unpublishApp(...args)
