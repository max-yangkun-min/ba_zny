function resolveAppVersion(): string {
  if (import.meta.env.DEV) return "DEV"
  const injected = import.meta.env.VITE_APP_VERSION
  if (typeof injected === "string" && injected.trim()) return injected.trim()
  return "unknown"
}

export const APP_VERSION = resolveAppVersion()
