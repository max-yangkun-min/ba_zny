/** A prepared package is not proof that the browser has loaded that build. */
export function extensionReadyState(params: {
  preparedBuildId?: string
  online: boolean
  connectedBuildId?: string | null
}): "prepared" | "connected" | "updated" | "idle" {
  if (!params.online) return params.preparedBuildId ? "prepared" : "idle"
  if (params.preparedBuildId && params.connectedBuildId === params.preparedBuildId) return "updated"
  return "connected"
}
