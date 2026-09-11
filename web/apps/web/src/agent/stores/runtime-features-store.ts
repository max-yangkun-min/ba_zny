import { create } from "zustand"
import { createClientActions, type ClientAwareState } from "./client-aware"

export type AsrProvider = "volcengine" | "qwen"

/** `/api/config` navTabs 的线格式。页签语义（路由、默认名）在 `@/lib/nav-tabs` 注册表里。 */
export interface NavTabSetting {
  id: string
  visible?: boolean
  name?: string
  icon?: string
  /** "panel" | "window"，空/缺省用注册表默认。 */
  open_mode?: string
  /** 非空 = 管理员自定义的链接页签，http(s) 地址，可含 {HOST} 占位符。 */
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
  /** Chat 顶部统计条是否展示（`/api/config` 下发）。默认不展示，记录始终开启。 */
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
