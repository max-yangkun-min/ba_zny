import {
  DEFAULT_FRONTEND_CONFIG,
  getStoredConfigSnapshot,
  readConfig,
  writeConfig,
} from "@/lib/webdav-config"
import { create } from "zustand"

interface ConfigState {
  backendUrl: string
  loading: boolean
  initialized: boolean
  loadConfig: () => Promise<void>
  setBackendUrl: (backendUrl: string) => Promise<void>
}

const initialConfig = getStoredConfigSnapshot()

export const useConfigStore = create<ConfigState>((set, get) => ({
  backendUrl: initialConfig.backendUrl,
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
        loading: false,
        initialized: true,
      })
    } catch {
      set({
        backendUrl: get().backendUrl || DEFAULT_FRONTEND_CONFIG.backendUrl,
        loading: false,
        initialized: true,
      })
    }
  },

  setBackendUrl: async (backendUrl) => {
    set({ backendUrl })

    await writeConfig({ backendUrl })

    set({ initialized: true })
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
