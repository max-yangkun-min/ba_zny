import { useMemo } from "react"
import type { LucideIcon } from "lucide-react"
import {
  BookOpen,
  Briefcase,
  CalendarClock,
  ChartColumn,
  Code2,
  Database,
  FileText,
  FolderKanban,
  Globe,
  LayoutGrid,
  Rocket,
  Sparkles,
  Store,
  Users,
  Wrench,
} from "lucide-react"
import { useRuntimeFeaturesStore, type NavTabSetting } from "@/agent"
import { useRenderModeStore } from "@/stores/render-mode-store"

/**
 * 可配置导航页签的唯一注册表。
 *
 * 页签在这里声明（路由、默认名称、默认图标），管理员配置只存差量
 * （显隐/改名/换图标/排序），由服务端 `/api/config` 的 navTabs 下发。
 * 三个渲染入口（UnifiedSidebar 的 rail 与展开态、移动端抽屉）和管理员
 * 面板都必须从这里取页签，不要再各自写死导航项。
 */
export type NavTabOpenMode = "panel" | "window"

export interface NavTabDef {
  id: string
  defaultName: string
  defaultIcon: LucideIcon
  href: string
  /** 精确匹配的高亮路径（wouter location）。 */
  matchPaths: string[]
  /** 管理员配置里展示的一句话介绍，说明这个页签是干什么的。 */
  description: string
  /** 默认打开方式：panel=右侧切换（同页路由），window=新开浏览器标签。
   * 全屏形态、会离开聊天布局的页面默认 window。管理员可改。 */
  defaultOpenMode?: NavTabOpenMode
  /** 页签依赖的平台能力。所在部署没接入时页签不渲染（管理员配置里会标注）。 */
  requires?: "hub"
}

export const NAV_TABS: NavTabDef[] = [
  {
    id: "skills",
    defaultName: "技能",
    defaultIcon: Sparkles,
    href: "/skills",
    matchPaths: ["/skills"],
    description: "团队沉淀的工作方法目录，点一个直接在对话中使用",
  },
  {
    id: "knowledge",
    defaultName: "知识库",
    defaultIcon: BookOpen,
    href: "/knowledge",
    matchPaths: ["/knowledge"],
    description: "团队的知识库，看到有哪些、点一个直接提问",
    requires: "hub",
  },
  {
    id: "apps",
    defaultName: "应用市场",
    defaultIcon: LayoutGrid,
    href: "/app-market",
    matchPaths: ["/app-market"],
    description: "同事发布的应用和我发布的应用，点击即可打开",
  },
  {
    id: "factory",
    defaultName: "软件工厂",
    defaultIcon: Code2,
    href: "/projects",
    matchPaths: ["/projects", "/projects/new", "/studio/app-dev"],
    description: "让智能体帮你把想法做成软件的工作台（全屏页面）",
    defaultOpenMode: "window",
  },
  {
    id: "scheduled",
    defaultName: "定时任务",
    defaultIcon: CalendarClock,
    href: "/scheduled",
    matchPaths: ["/scheduled"],
    description: "定时让智能体自动执行的任务（全屏页面）",
    defaultOpenMode: "window",
  },
]

/** 管理员可选的图标集。配置里存名字，认不出的名字回落到页签默认图标。 */
export const NAV_TAB_ICONS: Record<string, LucideIcon> = {
  code: Code2,
  calendar: CalendarClock,
  sparkles: Sparkles,
  folder: FolderKanban,
  book: BookOpen,
  grid: LayoutGrid,
  store: Store,
  wrench: Wrench,
  database: Database,
  file: FileText,
  chart: ChartColumn,
  users: Users,
  globe: Globe,
  rocket: Rocket,
  briefcase: Briefcase,
}

export interface ResolvedNavTab {
  id: string
  name: string
  Icon: LucideIcon
  href: string
  matchPaths: string[]
  /** panel=右侧切换（前端路由），window=新开浏览器标签。 */
  openMode: NavTabOpenMode
}

function resolveOpenMode(def: NavTabDef, setting: NavTabSetting | undefined): NavTabOpenMode {
  if (setting?.open_mode === "panel" || setting?.open_mode === "window") return setting.open_mode
  return def.defaultOpenMode ?? "panel"
}

function resolveOne(def: NavTabDef, setting: NavTabSetting | undefined): ResolvedNavTab {
  return {
    id: def.id,
    name: setting?.name?.trim() || def.defaultName,
    Icon: (setting?.icon && NAV_TAB_ICONS[setting.icon]) || def.defaultIcon,
    href: def.href,
    matchPaths: def.matchPaths,
    openMode: resolveOpenMode(def, setting),
  }
}

export interface NavCapabilities {
  hubEnabled?: boolean
}

function capabilityMet(def: NavTabDef, capabilities: NavCapabilities): boolean {
  if (def.requires === "hub") return Boolean(capabilities.hubEnabled)
  return true
}

/**
 * 把管理员配置合并到注册表：顺序以配置为准，配置里没有的页签
 * （升级后新增的）按注册表顺序补在后面、默认展示。依赖未接入平台能力
 * （如能力中心）的页签整体不渲染——展示一个必然打不开的页面更糟。
 */
export function resolveNavTabs(
  configured: NavTabSetting[],
  capabilities: NavCapabilities = { hubEnabled: true },
): ResolvedNavTab[] {
  const defs = new Map(NAV_TABS.map((def) => [def.id, def]))
  const result: ResolvedNavTab[] = []
  const seen = new Set<string>()
  for (const setting of configured) {
    const def = defs.get(setting.id)
    if (!def || seen.has(def.id)) continue
    seen.add(def.id)
    if (setting.visible === false || !capabilityMet(def, capabilities)) continue
    result.push(resolveOne(def, setting))
  }
  for (const def of NAV_TABS) {
    if (seen.has(def.id) || !capabilityMet(def, capabilities)) continue
    result.push(resolveOne(def, undefined))
  }
  return result
}

/** 当前应展示的导航页签。lite 模式下只保留对话，跟改动前的桌面行为一致。 */
export function useNavTabs(): ResolvedNavTab[] {
  const configured = useRuntimeFeaturesStore((state) => state.navTabs)
  const hubEnabled = useRuntimeFeaturesStore((state) => state.hubEnabled)
  const lite = useRenderModeStore((state) => state.renderMode === "lite")
  return useMemo(
    () => (lite ? [] : resolveNavTabs(configured, { hubEnabled })),
    [configured, hubEnabled, lite],
  )
}
