import { usePackProfileStore } from "@/agent/stores/pack-profile-store"
import { useRenderModeStore } from "@/stores/render-mode-store"
import { useMemo } from "react"
import type { PackProfile } from "@blade-hq/agent-client"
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

export type NavTabOpenMode = "panel" | "window"

export interface NavTabDef {
  id: string
  defaultName: string
  defaultIcon: LucideIcon
  href: string
  matchPaths: string[]
  description: string
  defaultOpenMode?: NavTabOpenMode
  defaultVisible?: boolean
  requires?: "hub"
}

export const NAV_TABS: NavTabDef[] = [
  {
    id: "connectors", defaultName: "连接器", defaultIcon: Link2,
    href: "/connectors", matchPaths: ["/connectors"],
    description: "连接业务系统，创建和管理自己的连接器",
  },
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
    defaultVisible: false,
  },
]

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
  openMode: NavTabOpenMode
  kind: "builtin" | "link"
  url?: string
}

export const NAV_STORE_GROUP_ID = "store"
export const NAV_STORE_GROUP_NAME = "商店"
export const NAV_STORE_GROUP_TAB_IDS: readonly string[] = ["skills", "knowledge", "apps"]

export interface NavStoreGroup {
  kind: "store"
  id: string
  name: string
  Icon: LucideIcon
  tabs: ResolvedNavTab[]
}

export type NavEntry = ResolvedNavTab | NavStoreGroup

export function groupNavEntries(
  tabs: ResolvedNavTab[],
  groupIntoStore: boolean,
): NavEntry[] {
  const group = createStoreGroup(tabs, groupIntoStore)
  if (!group) return tabs
  const entries: NavEntry[] = []
  let placed = false
  for (const tab of tabs) {
    if (!group.tabs.includes(tab)) { entries.push(tab); continue }
    if (!placed) { entries.push(group); placed = true }
  }
  return entries
}

function createStoreGroup(tabs: ResolvedNavTab[], enabled: boolean): NavStoreGroup | null {
  if (!enabled) return null
  const members = tabs.filter((tab) => tab.kind === "builtin" && NAV_STORE_GROUP_TAB_IDS.includes(tab.id))
  if (members.length < 2) return null

  // id 在这里只当 React key（三个渲染入口都拿它当 key），所以必须和列表里已有的
  // 页签 id 都不同。管理员自定义链接页签的 id 是任意的（面板生成 `link-xxx`，但
  // 服务端不校验未知 id，手写配置可以是任何字符串），撞上就会出现两个同 key 的
  // 条目，列表复用错元素。让合成的那一个让位，管理员给的数据不动。
  let groupId = NAV_STORE_GROUP_ID
  while (tabs.some((tab) => tab.id === groupId)) groupId = `${groupId}-group`

  return {
    kind: "store",
    id: groupId,
    name: NAV_STORE_GROUP_NAME,
    Icon: Store,
    tabs: members,
  }
}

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

export function resolveNavTabs(
  configured: NavTabSetting[],
  capabilities: NavCapabilities = { hubEnabled: true },
  profile: PackProfile | null = null,
): ResolvedNavTab[] {
  const defs = new Map(NAV_TABS.map((def) => [def.id, def]))
  const result: ResolvedNavTab[] = []
  const seen = new Set<string>()
  for (const setting of configured) {
    if (seen.has(setting.id)) continue
    const def = defs.get(setting.id)
    if (!def) {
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
    // With a profile, Go has already resolved defaults and explicit style shows.
    if (profile ? !profile.regions.nav?.some(component => component.id === `nav.${def.id}`) : def.defaultVisible === false) continue
    result.push(resolveOne(def, undefined))
  }
  return result
}

function useNavTabs(profile: PackProfile | null): ResolvedNavTab[] {
  const configured = useRuntimeFeaturesStore((state) => state.navTabs)
  const hubEnabled = useRuntimeFeaturesStore((state) => state.hubEnabled)
  return useMemo(() => resolveNavTabs(configured, { hubEnabled }, profile), [configured, hubEnabled, profile])
}

/** The profile supplies ordering, including fixed administrator links and the
 * optional store slot. Renderer availability and labels still come from tabs. */
export function resolveNavEntries(tabs: ResolvedNavTab[], profile: PackProfile | null, search = typeof window === "undefined" ? "" : window.location.search): NavEntry[] {
  // URL lite is the established embedding mode; style lite only reduces detail.
  if (new URLSearchParams(search).get("render_mode")==="lite") return []
  const components = profile?.regions.nav ?? []
  const byId = new Map<string, ResolvedNavTab>()
  for (const component of components) {
    if (component.pack && component.kind === "iframe") {
      const href = `/pack/${encodeURIComponent(component.pack)}/${encodeURIComponent(component.id)}`
      byId.set(component.id, { id: component.id, name: component.title, Icon: LayoutGrid, href, matchPaths: [href], openMode: "panel", kind: "builtin" })
    } else {
      const tab = tabs.find((tab) => `${tab.kind === "link" ? "admin-link" : "nav"}.${tab.id}` === component.id)
      if (tab) byId.set(component.id, tab)
    }
  }
  const group = createStoreGroup([...byId.values()], components.some((component) => component.id === "nav.store"))
  return components.flatMap((component): NavEntry[] => {
    if (component.id === "nav.store") return group ? [group] : []
    const tab = byId.get(component.id)
    if (!tab || group?.tabs.includes(tab)) return []
    return [tab]
  })
}

export function useNavEntries(): NavEntry[] {
  const profile = usePackProfileStore((state) => state.profile)
  const tabs = useNavTabs(profile)
  const urlMode = useRenderModeStore(state=>state.urlRenderMode)
  // A locally saved pre-style "lite" mode hid navigation. Keep that for existing
  // users until they change style (which clears it); URL and developer view win.
  const legacyLite = useRenderModeStore((state) => !state.developerView && state.legacyLite)
  const mode = urlMode ?? (legacyLite ? "lite" : null)
  return useMemo(() => resolveNavEntries(tabs, profile, mode ? `?render_mode=${mode}` : ""), [tabs, profile, mode])
}
