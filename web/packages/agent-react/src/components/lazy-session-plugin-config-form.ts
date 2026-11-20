import { lazy } from "react"

export const SessionPluginConfigForm = lazy(async () => ({
  default: (await import("./SessionPluginConfigForm")).SessionPluginConfigForm,
}))
