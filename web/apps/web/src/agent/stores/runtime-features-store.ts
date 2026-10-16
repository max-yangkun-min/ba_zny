import { create } from "zustand"
import { createClientActions, type ClientAwareState } from "./client-aware"

export type AsrProvider = "volcengine" | "qwen"

export interface NavTabSetting {
  id: string
  visible?: boolean
  name?: string
  icon?: string
  open_mode?: string
  url?: string
}

interface RuntimeFeaturesState extends ClientAwareState {
  asrEnabled: boolean
  asrProvider: AsrProvider
  publicSharingEnabled: boolean
  memoryEnabled: boolean
  checkpointsEnabled: boolean
  navTabs: NavTabSetting[]
  hubEnabled: boolean
  osEnabled: boolean
  siteVisitsVisible: boolean
  setFeatures: (features: {
    asrEnabled?: boolean
    asrProvider?: AsrProvider
    publicSharingEnabled?: boolean
    memoryEnabled?: boolean
    checkpointsEnabled?: boolean
    navTabs?: NavTabSetting[]
    hubEnabled?: boolean
    osEnabled?: boolean
    siteVisitsVisible?: boolean
  }) => void
}

export const useRuntimeFeaturesStore = create<RuntimeFeaturesState>((set) => ({
  ...createClientActions(set),
  asrEnabled: false,
  asrProvider: "volcengine",
  publicSharingEnabled: false,
  memoryEnabled: false,
  checkpointsEnabled: false,
  navTabs: [],
  hubEnabled: false,
  osEnabled: false,
  siteVisitsVisible: false,
  setFeatures: (features) =>
    set((prev) => ({
      asrEnabled: features.asrEnabled ?? prev.asrEnabled,
      asrProvider: features.asrProvider ?? prev.asrProvider,
      publicSharingEnabled:
        features.publicSharingEnabled ?? prev.publicSharingEnabled,
      memoryEnabled: features.memoryEnabled ?? prev.memoryEnabled,
      checkpointsEnabled: features.checkpointsEnabled ?? prev.checkpointsEnabled,
      navTabs: features.navTabs ?? prev.navTabs,
      hubEnabled: features.hubEnabled ?? prev.hubEnabled,
      osEnabled: features.osEnabled ?? prev.osEnabled,
      siteVisitsVisible: features.siteVisitsVisible ?? prev.siteVisitsVisible,
    })),
}))
