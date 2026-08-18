import {
  EMPTY_PLATFORM_ENDPOINTS,
  loadPlatformEndpoints,
  resolveServiceUrl,
  type PlatformEndpoints,
  type PlatformServiceName,
} from "@blade-hq/agent-client"

let endpoints: PlatformEndpoints = EMPTY_PLATFORM_ENDPOINTS

export async function initializePlatformEndpoints(): Promise<void> {
  const deploymentBaseUrl = new URL(import.meta.env.BASE_URL, document.baseURI).toString()
  endpoints = await loadPlatformEndpoints({ baseUrl: deploymentBaseUrl })
}

export function platformServiceUrl(
  name: PlatformServiceName,
  path = "",
): string | null {
  return resolveServiceUrl(endpoints, name, path)
}
