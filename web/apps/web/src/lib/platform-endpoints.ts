import {
  EMPTY_PLATFORM_ENDPOINTS,
  loadPlatformEndpoints,
  resolveServiceUrl,
  type PlatformEndpoints,
  type PlatformServiceName,
} from "@blade-hq/agent-client/internal"
import { useSyncExternalStore } from "react"

let endpoints: PlatformEndpoints = EMPTY_PLATFORM_ENDPOINTS
let loading: Promise<void> | null = null
const listeners = new Set<() => void>()

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function publish(next: PlatformEndpoints) {
  endpoints = next
  for (const listener of [...listeners]) listener()
}

export function initializePlatformEndpoints(): Promise<void> {
  if (!loading) {
    const deploymentBaseUrl = new URL(import.meta.env.BASE_URL, document.baseURI).toString()
    loading = loadPlatformEndpoints({ baseUrl: deploymentBaseUrl }).then(publish, () => undefined)
  }
  return loading
}

export function platformServiceUrl(name: PlatformServiceName, path = ""): string | null {
  return resolveServiceUrl(endpoints, name, path)
}

export function usePlatformServiceUrl(name: PlatformServiceName, path = ""): string | null {
  return useSyncExternalStore(
    subscribe,
    () => resolveServiceUrl(endpoints, name, path),
    () => null,
  )
}
