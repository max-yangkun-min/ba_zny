import {
  DEFAULT_FRONTEND_CONFIG,
  getStoredConfigSnapshot,
  readConfig,
  writeConfig,
} from "@/lib/webdav-config"
import { create } from "zustand"

interface ConfigState {
  backendUrl: string
  browserUrl: string
  loading: boolean
  initialized: boolean
  loadConfig: () => Promise<void>
  saveConfig: (config: { backendUrl: string; browserUrl: string }) => Promise<void>
  setBackendUrl: (backendUrl: string) => Promise<void>
}

const initialConfig = getStoredConfigSnapshot()

export const useConfigStore = create<ConfigState>((set, get) => ({
  backendUrl: initialConfig.backendUrl,
  browserUrl: initialConfig.browserUrl,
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
        backendUrl: config.backendUrl,
        browserUrl: config.browserUrl,
        loading: false,
        initialized: true,
      })
    } catch {
      set({
        backendUrl: get().backendUrl || DEFAULT_FRONTEND_CONFIG.backendUrl,
        browserUrl: get().browserUrl || DEFAULT_FRONTEND_CONFIG.browserUrl,
        loading: false,
        initialized: true,
      })
    }
  },

  saveConfig: async (config) => {
    const nextConfig = {
      backendUrl: config.backendUrl.trim(),
      browserUrl: config.browserUrl.trim(),
    }
    set(nextConfig)

    await writeConfig(nextConfig)

    set({ initialized: true })
  },

  setBackendUrl: async (backendUrl) => {
    await get().saveConfig({
      backendUrl,
      browserUrl: get().browserUrl,
    })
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
