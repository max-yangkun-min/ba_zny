import type { PublishedAppsResource } from "../../client/resources/published-apps"
import { getClient } from "./client"

export type * from "../../client/resources/published-apps"
export type * from "../schemas/published-apps"

const r = (): PublishedAppsResource => getClient().publishedApps

export const listPublishedApps = (
  ...args: Parameters<PublishedAppsResource["listPublishedApps"]>
) => r().listPublishedApps(...args)

export const unpublishApp = (...args: Parameters<PublishedAppsResource["unpublishApp"]>) =>
  r().unpublishApp(...args)
