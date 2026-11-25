import navIcons from "../../../../../ba/internal/pack/nav-icons.json"
import { DEFAULT_AGENT_APPEARANCE } from "./agent-appearance"
import type { PackProfile, ProfileComponent } from "@blade-hq/agent-client"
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
    defaultName: DEFAULT_AGENT_APPEARANCE.softwareFactoryTitle,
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

const iconComponents = { Code2, CalendarClock, Sparkles, FolderKanban, BookOpen, LayoutGrid, Store, Wrench, Database, FileText, ChartColumn, Users, Globe, Rocket, Briefcase, Link2 }
export const NAV_TAB_ICONS = Object.assign(
  Object.create(null) as Record<string, LucideIcon>,
  Object.fromEntries(Object.entries(navIcons).map(([id, component]) => [id, iconComponents[component as keyof typeof iconComponents]])),
)

export interface ResolvedNavTab {
  id: string
  name: string
  Icon: LucideIcon
  href: string
  matchPaths: string[]
  openMode: NavTabOpenMode
  kind: "builtin" | "link" | "action"
  component?: ProfileComponent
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

export interface MiniappNavGroup {
  kind: "miniapps"
  id: string
  name: string
  Icon: LucideIcon
  tabs: ResolvedNavTab[]
}

export type NavEntry = ResolvedNavTab | NavStoreGroup | MiniappNavGroup

function navPresentation(component: ProfileComponent | undefined, name: string, Icon: LucideIcon) {
  return {
    name: component?.title_override ? component.title : name,
    Icon: NAV_TAB_ICONS[component?.icon ?? ""] ?? Icon,
  }
}

function createStoreGroup(tabs: ResolvedNavTab[], enabled: boolean, component?: ProfileComponent): NavStoreGroup | null {
  if (!enabled) return null
  const members = tabs.filter((tab) => tab.kind === "builtin" && NAV_STORE_GROUP_TAB_IDS.includes(tab.id))
  if (members.length < 2) return null

  return {
    kind: "store",
    id: NAV_STORE_GROUP_ID,
    ...navPresentation(component, NAV_STORE_GROUP_NAME, Store),
    tabs: members,
  }
}

export const MAX_NAV_TABS = 64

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

export function getNavDefaultName(def: NavTabDef, softwareFactoryTitle?: string): string {
  return def.id === "factory" ? softwareFactoryTitle ?? def.defaultName : def.defaultName
}

interface NavOptions {
  hubEnabled?: boolean
  softwareFactoryTitle?: string
}

export function resolveNavEntries(
  profile: PackProfile | null,
  options: NavOptions = { hubEnabled: true },
): NavEntry[] {
  const components = profile?.regions.nav ?? []
  const definitions = new Map(NAV_TABS.map((def) => [`nav.${def.id}`, def]))
  const byId = new Map<string, ResolvedNavTab>()
  for (const component of components) {
    const icon = NAV_TAB_ICONS[component.icon ?? ""]
    const entry = { id: component.id, name: component.title, matchPaths: [] }
    switch (component.kind) {
      case "iframe": {
        if (!component.pack) break
        const href = packPageHref(component.pack, component.id)
        byId.set(component.id, { ...entry, Icon: icon ?? LayoutGrid, href, matchPaths: [href], openMode: "panel", kind: "builtin" })
        break
      }
      case "link": {
        const url = component.url ?? ""
        if (isValidLinkTabUrl(url) && !isSameOriginLinkUrl(url)) {
          byId.set(component.id, { ...entry, Icon: icon ?? Link2, href: resolveAppUrl(url), openMode: "window", kind: "link", url })
        }
        break
      }
      case "action":
        if (component.action && component.pack) {
          byId.set(component.id, { ...entry, Icon: icon ?? Rocket, href: "", openMode: "panel", kind: "action", component })
        }
        break
      default: {
        const def = definitions.get(component.id)
        if (!def || (def.requires === "hub" && !options.hubEnabled)) break
        byId.set(component.id, {
          id: def.id,
          ...navPresentation(component, getNavDefaultName(def, options.softwareFactoryTitle), def.defaultIcon),
          href: def.href,
          matchPaths: def.matchPaths,
          openMode: component.open_mode ?? def.defaultOpenMode ?? "panel",
          kind: "builtin",
        })
      }
    }
  }
  const store = components.find((component) => component.id === "nav.store")
  const group = createStoreGroup([...byId.values()], Boolean(store), store)
  const entries = components.flatMap((component): NavEntry[] => {
    if (component.id === "nav.store") return group ? [group] : []
    const tab = byId.get(component.id)
    if (!tab || component.kind === "iframe" || group?.tabs.includes(tab)) return []
    return [tab]
  })
  const miniappTabs = components.flatMap((component) => {
    const tab = byId.get(component.id)
    return component.kind === "iframe" && tab ? [tab] : []
  })
  if (miniappTabs.length) entries.push({ kind: "miniapps", id: "miniapps", name: "小程序", Icon: LayoutGrid, tabs: miniappTabs })
  return entries
}

export function packPageHref(pack: string, id: string): string {
  return `/pack/${encodeURIComponent(pack)}/${encodeURIComponent(id)}`
}
