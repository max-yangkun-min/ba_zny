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
      // 与其他启动期偏好同一次批量读取；值原样返回，只有 "true" 算开启（与专用路由的归一规则一致）。
      const persistentDefault =
        (await startupPreferencesApi.readStartupPreference("sandbox.persistent_default")) === "true"
      set({ persistentDefault, persistentDefaultLoaded: true })
    } catch {
      // 不标 loaded —— 拉取失败时不假装已经拿到服务端偏好，调用方还有机会重试。
      // 初值是 true（持久模式），所以失败时界面显示的是「未确认」而不是某个具体值。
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
    // 注意：persistentDefault 的拉取不放这里 —— 它依赖 cookie 鉴权，
    // 由 lib/bootstrap-app.ts 在身份确认后再触发。
  })
}
