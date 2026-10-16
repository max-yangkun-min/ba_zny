import {
  DEFAULT_FRONTEND_CONFIG,
  getStoredConfigSnapshot,
  readConfig,
  writeConfig,
} from "@/lib/webdav-config"
import { startupPreferencesApi, userPreferencesApi } from "@/agent"
import { create } from "zustand"

interface ConfigState {
  browserUrl: string
  persistentDefault: boolean
  persistentDefaultLoaded: boolean
  loading: boolean
  initialized: boolean
  loadConfig: () => Promise<void>
  saveConfig: (config: { browserUrl: string }) => Promise<void>
  hydratePersistentDefault: () => Promise<void>
  setPersistentDefault: (enabled: boolean) => Promise<void>
}

const initialConfig = getStoredConfigSnapshot()

export const useConfigStore = create<ConfigState>((set, get) => ({
  browserUrl: initialConfig.browserUrl,
  persistentDefault: true,
  persistentDefaultLoaded: false,
  loading: false,
  initialized: false,

  loadConfig: async () => {
    if (get().loading) {
      return
    }

    set({ loading: true })

    try {
      const config = await readConfig()
      set({
        browserUrl: config.browserUrl,
        loading: false,
        initialized: true,
      })
    } catch {
      set({
        browserUrl: get().browserUrl || DEFAULT_FRONTEND_CONFIG.browserUrl,
        loading: false,
        initialized: true,
      })
    }
  },

  saveConfig: async (config) => {
    const nextConfig = {
      browserUrl: config.browserUrl.trim(),
    }
    set(nextConfig)

    await writeConfig(nextConfig)

    set({ initialized: true })
  },

  hydratePersistentDefault: async () => {
    try {
      const persistentDefault =
        (await startupPreferencesApi.readStartupPreference("sandbox.persistent_default")) === "true"
      set({ persistentDefault, persistentDefaultLoaded: true })
    } catch {
    }
  },

  setPersistentDefault: async (enabled) => {
    set({ persistentDefault: enabled })
    try {
      await userPreferencesApi.setPersistentDefault(enabled)
      startupPreferencesApi.rememberStartupPreference("sandbox.persistent_default", enabled ? "true" : "false")
    } catch {
      return
    }
  },
}))

if (typeof window !== "undefined") {
  queueMicrotask(() => {
    const { initialized, loading, loadConfig } = useConfigStore.getState()
    if (!initialized && !loading) {
      void loadConfig()
    }
  })
}
