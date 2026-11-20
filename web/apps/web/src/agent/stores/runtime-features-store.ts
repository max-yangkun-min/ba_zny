import { create } from "zustand"
import { shallow } from "zustand/shallow"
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

export interface SiteNotice {
  enabled: boolean
  title: string
  body: string
  notice_id: string
}

const NO_SITE_NOTICE: SiteNotice = { enabled: false, title: "", body: "", notice_id: "" }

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
  /** 首页顶部的全站通知条；管理员没开或没有内容时 enabled=false。 */
  siteNotice: SiteNotice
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
    siteNotice?: SiteNotice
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
  siteNotice: NO_SITE_NOTICE,
  setFeatures: (features) =>
    set((prev) => ({
      asrEnabled: features.asrEnabled ?? prev.asrEnabled,
      asrProvider: features.asrProvider ?? prev.asrProvider,
      publicSharingEnabled:
        features.publicSharingEnabled ?? prev.publicSharingEnabled,
      memoryEnabled: features.memoryEnabled ?? prev.memoryEnabled,
      checkpointsEnabled: features.checkpointsEnabled ?? prev.checkpointsEnabled,
      navTabs: features.navTabs && (features.navTabs.length !== prev.navTabs.length ||
        features.navTabs.some((tab, index) => !shallow(tab, prev.navTabs[index])))
        ? features.navTabs : prev.navTabs,
      hubEnabled: features.hubEnabled ?? prev.hubEnabled,
      osEnabled: features.osEnabled ?? prev.osEnabled,
      siteVisitsVisible: features.siteVisitsVisible ?? prev.siteVisitsVisible,
      siteNotice: features.siteNotice ?? prev.siteNotice,
    })),
}))
