import { create } from "zustand"
import { createClientActions, type ClientAwareState } from "./client-aware"

export type AsrProvider = "volcengine" | "qwen"

interface RuntimeFeaturesState extends ClientAwareState {
  asrEnabled: boolean
  asrProvider: AsrProvider
  publicSharingEnabled: boolean
  memoryEnabled: boolean
  checkpointsEnabled: boolean
  setFeatures: (features: {
    asrEnabled?: boolean
    asrProvider?: AsrProvider
    publicSharingEnabled?: boolean
    memoryEnabled?: boolean
    checkpointsEnabled?: boolean
  }) => void
}

/**
 * 运行期特性开关（由后端 /api/config 下发）。默认全部关闭，main.tsx 启动时 fetch 一次填充。
 */
export const useRuntimeFeaturesStore = create<RuntimeFeaturesState>((set) => ({
  ...createClientActions(set),
  asrEnabled: false,
  asrProvider: "volcengine",
  publicSharingEnabled: false,
  memoryEnabled: false,
  checkpointsEnabled: false,
  setFeatures: (features) =>
    set((prev) => ({
      asrEnabled: features.asrEnabled ?? prev.asrEnabled,
      asrProvider: features.asrProvider ?? prev.asrProvider,
      publicSharingEnabled:
        features.publicSharingEnabled ?? prev.publicSharingEnabled,
      memoryEnabled: features.memoryEnabled ?? prev.memoryEnabled,
      checkpointsEnabled: features.checkpointsEnabled ?? prev.checkpointsEnabled,
    })),
}))
