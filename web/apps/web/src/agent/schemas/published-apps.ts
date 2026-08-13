import { type } from "arktype"

export const PublishedAppStatus = type("'running' | 'restarting' | 'exited'")
export type PublishedAppStatus = typeof PublishedAppStatus.infer

export const PublishedApp = type({
  session_id: "string",
  name: "string",
  "analytics_app_id?": "string | null",
  "deployment_source?": "'legacy' | 'blade_os'",
  "deployment_present?": "boolean",
  url: "string",
  host_port: "number",
  app_port: "number",
  icon: "string",
  open_in: "string",
  created_at: "number",
  status: PublishedAppStatus,
  os_app_id: "string",
  os_registered: "boolean",
})
export type PublishedApp = typeof PublishedApp.infer

export const PublishedAppListResponse = type({
  items: PublishedApp.array(),
})
export type PublishedAppListResponse = typeof PublishedAppListResponse.infer

export const UnpublishAppResponse = type({
  ok: "boolean",
  "os_app_id?": "string",
  "os_registered?": "boolean",
})
export type UnpublishAppResponse = typeof UnpublishAppResponse.infer
