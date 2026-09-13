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
  Link2,
} from "lucide-react"
import { useRuntimeFeaturesStore, type NavTabSetting } from "@/agent"
import { resolveAppUrl } from "@/lib/published-apps"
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
  /** 全屏形态、会离开聊天布局的页面默认 window。管理员可改。 */
  defaultOpenMode?: NavTabOpenMode
  /** 默认是否展示。未配置过的页签（升级后新增、还没被管理员碰过）用它做默认。
   * 缺省为 true——新页签默认出现在导航里，由管理员决定要不要收起来。 */
  defaultVisible?: boolean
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
    description: "能力中心的技能目录（含未安装），点一个直接在对话中使用",
    requires: "hub",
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
    id: "group-chat",
    defaultName: "协同",
    defaultIcon: Users,
    href: "/group-chat",
    matchPaths: ["/group-chat"],
    description: "多人与多个智能体在同一个空间里协作的群聊",
    // 还在验证阶段，默认不出现在导航里；管理员在导航配置里打开后才展示。
    defaultVisible: false,
  },
  {
    id: "scheduled",
    defaultName: "定时任务",
    defaultIcon: CalendarClock,
    href: "/scheduled",
    matchPaths: ["/scheduled"],
    description: "定时让智能体自动执行的任务",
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
  link: Link2,
}

export interface ResolvedNavTab {
  id: string
  name: string
  Icon: LucideIcon
  href: string
  matchPaths: string[]
  /** panel=右侧切换（前端路由），window=新开浏览器标签。 */
  openMode: NavTabOpenMode
  /** link = 管理员自定义的链接页签。 */
  kind: "builtin" | "link"
  /** 链接页签的原始地址（可含 {HOST}）。 */
  url?: string
}

/** 产品层面的页签总数上限（管理面板执行）。服务端硬上限（nav_config.MAX_NAV_TABS=64）
 * 故意更宽：面板保存总会带上全部内置行，两端同值会让满配配置永远保存不进去。 */
export const MAX_NAV_TABS = 32

/** 该地址解析后是否与当前站点同源。同源地址不允许做链接页签：内嵌时 sandbox
 * 失效、新窗口打开时不可信内容（如智能体产出的工作区 HTML）会带着 ba 的
 * 登录态执行。只能在浏览器侧判——服务端不可靠知道自己的对外 origin。 */
export function isSameOriginLinkUrl(url: string): boolean {
  if (typeof window === "undefined") return false
  try {
    return new URL(resolveAppUrl(url.trim()), window.location.href).origin === window.location.origin
  } catch {
    return false
  }
}

/** 链接页签地址只认 http(s) 且必须是完整可解析的 URL（含主机名）。
 * javascript: 等伪协议和 http://、"https:// x" 这类残缺地址都拒绝，
 * 与服务端校验语义一致。{HOST} 占位符按合法主机名代入解析。 */
export function isValidLinkTabUrl(url: string): boolean {
  const trimmed = url.trim()
  if (!/^https?:\/\//i.test(trimmed) || /\s/.test(trimmed)) return false
  try {
    return Boolean(new URL(trimmed.replace(/\{HOST\}/g, "host.invalid")).hostname)
  } catch {
    return false
  }
}

function resolveLink(setting: NavTabSetting): ResolvedNavTab | null {
  const url = setting.url?.trim() ?? ""
  if (!isValidLinkTabUrl(url)) return null
  // 链接页签一律新开标签。内嵌（右侧打开）已明确砍掉：iframe 的
  // allow-scripts+allow-same-origin 挡不住内嵌应用加载后自行跳转回 ba
  // 同源地址执行不可信内容，收益配不上这个面。
  return {
    id: setting.id,
    name: setting.name?.trim() || "链接",
    Icon: (setting.icon && NAV_TAB_ICONS[setting.icon]) || Link2,
    href: resolveAppUrl(url),
    matchPaths: [],
    openMode: "window",
    kind: "link",
    url,
  }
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
    kind: "builtin",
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
    if (seen.has(setting.id)) continue
    const def = defs.get(setting.id)
    if (!def) {
      // 注册表里没有的 id：带合法 url 的是管理员自定义链接页签，其余忽略。
      const link = resolveLink(setting)
      if (link) {
        seen.add(setting.id)
        if (setting.visible !== false) result.push(link)
      }
      continue
    }
    seen.add(def.id)
    if (setting.visible === false || !capabilityMet(def, capabilities)) continue
    result.push(resolveOne(def, setting))
  }
  for (const def of NAV_TABS) {
    if (seen.has(def.id) || !capabilityMet(def, capabilities)) continue
    if (def.defaultVisible === false) continue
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
