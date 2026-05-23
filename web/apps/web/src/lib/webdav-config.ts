export interface FrontendConfig {
  backendUrl: string
  browserUrl: string
}

const CONFIG_URL = "/frontend_config/settings.json"
const LOCAL_STORAGE_KEY = "blade-agent.frontend-config"

export const DEFAULT_FRONTEND_CONFIG: FrontendConfig = {
  backendUrl: "",
  browserUrl: "",
}

function isBrowser() {
  return typeof window !== "undefined" && typeof window.localStorage !== "undefined"
}

function normalizeConfig(config: Partial<FrontendConfig> | null | undefined): FrontendConfig {
  return {
    backendUrl:
      typeof config?.backendUrl === "string"
        ? config.backendUrl.trim()
        : DEFAULT_FRONTEND_CONFIG.backendUrl,
    browserUrl:
      typeof config?.browserUrl === "string"
        ? config.browserUrl.trim()
        : DEFAULT_FRONTEND_CONFIG.browserUrl,
  }
}

function readLocalConfig(): FrontendConfig {
  if (!isBrowser()) {
    return DEFAULT_FRONTEND_CONFIG
  }

  const stored = window.localStorage.getItem(LOCAL_STORAGE_KEY)
  if (!stored) {
    return DEFAULT_FRONTEND_CONFIG
  }

  try {
    return normalizeConfig(JSON.parse(stored) as Partial<FrontendConfig>)
  } catch {
    return DEFAULT_FRONTEND_CONFIG
  }
}

function writeLocalConfig(config: FrontendConfig) {
  if (!isBrowser()) {
    return
  }

  window.localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(config))
}

export function getStoredConfigSnapshot() {
  return readLocalConfig()
}

export async function readConfig(): Promise<FrontendConfig> {
  try {
    const response = await fetch(CONFIG_URL, { // SDK-EXEMPT: frontend WebDAV config is served outside the backend SDK
      method: "GET",
      headers: {
        Accept: "application/json",
      },
    })

    if (response.ok) {
      const config = normalizeConfig((await response.json()) as Partial<FrontendConfig>)
      writeLocalConfig(config)
      return config
    }

    if (response.status !== 404) {
      throw new Error(`Failed to read config: ${response.status}`)
    }
  } catch {
    return readLocalConfig()
  }

  return readLocalConfig()
}

export async function writeConfig(config: FrontendConfig): Promise<boolean> {
  const normalizedConfig = normalizeConfig(config)
  writeLocalConfig(normalizedConfig)

  try {
    const response = await fetch(CONFIG_URL, { // SDK-EXEMPT: frontend WebDAV config is served outside the backend SDK
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(normalizedConfig, null, 2),
    })

    return response.ok || response.status === 201 || response.status === 204
  } catch {
    return false
  }
}
