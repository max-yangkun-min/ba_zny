import type { BladeClient, CapabilitySnapshot } from "@blade-hq/agent-client"
import { useEffect, useState } from "react"

/** Refresh at the authority's expiry without retaining an expired allow on errors. */
export function useCapabilities(client: BladeClient): CapabilitySnapshot | null {
  const token = client.token
  const [state, setState] = useState<{ client: BladeClient; token: string | null; value: CapabilitySnapshot } | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    const refresh = async () => {
      let delay = 5000
      try {
        const value = await client.capabilities.get({ signal: controller.signal })
        if (controller.signal.aborted) return
        const remaining = Date.parse(value.expires_at) - Date.now()
        if (value.status === "known" && remaining > 0) {
          setState({ client, token, value })
          delay = Math.min(25_000, Math.max(1000, remaining - 5000))
        } else setState({ client, token, value: { ...value, status: "unknown", capabilities: [] } })
      } catch {
        if (!controller.signal.aborted) setState({ client, token, value: { status: "unknown", capabilities: [], expires_at: new Date().toISOString() } })
      }
      if (!controller.signal.aborted) timer = setTimeout(() => { void refresh() }, Math.max(1000, delay))
    }
    void refresh()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [client, token])
  if (state?.client !== client || state.token !== token) return null
  if (state.value.status === "known" && Date.parse(state.value.expires_at) <= Date.now()) return null
  return state.value
}
