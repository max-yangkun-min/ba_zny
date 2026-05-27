import {
  DEFAULT_FRONTEND_CONFIG,
  getStoredConfigSnapshot,
  readConfig,
  writeConfig,
} from "@/lib/webdav-config"
import { userPreferencesApi } from "@blade-hq/agent-kit/react"
import { create } from "zustand"

interface ConfigState {
  backendUrl: string
  browserUrl: string
  persistentDefault: boolean
  persistentDefaultLoaded: boolean
  loading: boolean
  initialized: boolean
  loadConfig: () => Promise<void>
  saveConfig: (config: { backendUrl: string; browserUrl: string }) => Promise<void>
  setBackendUrl: (backendUrl: string) => Promise<void>
  hydratePersistentDefault: () => Promise<void>
  setPersistentDefault: (enabled: boolean) => Promise<void>
}

const initialConfig = getStoredConfigSnapshot()

export const useConfigStore = create<ConfigState>((set, get) => ({
  backendUrl: initialConfig.backendUrl,
  browserUrl: initialConfig.browserUrl,
  persistentDefault: false,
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

  hydratePersistentDefault: async () => {
    try {
      const persistentDefault = await userPreferencesApi.getPersistentDefault()
      set({ persistentDefault, persistentDefaultLoaded: true })
    } catch {
      // 不标 loaded —— 让 auth 完成后调用方有机会重试。
      // 持久失败的最坏后果是 toggle 显示默认值 false（临时模式），可以接受。
    }
  },

  setPersistentDefault: async (enabled) => {
    set({ persistentDefault: enabled })
    try {
      await userPreferencesApi.setPersistentDefault(enabled)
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
    // 注意：persistentDefault 的拉取不放这里 —— 它依赖 cookie 鉴权，
    // 必须等 App.tsx 的 hydrateFromCookie 完成后再触发。
  })
}
