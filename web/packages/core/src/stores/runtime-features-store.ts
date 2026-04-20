import { create } from "zustand"

interface RuntimeFeaturesState {
  asrEnabled: boolean
  setFeatures: (features: { asrEnabled?: boolean }) => void
}

/**
 * 运行期特性开关（由后端 /api/config 下发）。默认全部关闭，main.tsx 启动时 fetch 一次填充。
 */
export const useRuntimeFeaturesStore = create<RuntimeFeaturesState>((set) => ({
  asrEnabled: false,
  setFeatures: (features) =>
    set((prev) => ({
      asrEnabled: features.asrEnabled ?? prev.asrEnabled,
    })),
}))
