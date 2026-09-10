import type { PluginCatalogEntry, SessionPlugin, SessionPluginConfigSummary } from "@blade-hq/agent-client"

/**
 * 连接器面板里的一行插件。
 *
 * 展示字段（名称、图标）和启用状态分开表达：目录接口在没有会话时也能给出名称与
 * 图标，而「这次会话是否启用」只有会话接口知道。首页候选行恒为 `active: false`，
 * 因为它只是待选，不代表已经激活。
 */
export interface PluginConnectorItem {
  name: string
  display_name: string | null
  /** 图标 token；null 时显示统一占位，不隐藏整行。 */
  icon: string | null
  /** 图标从哪个接口取：账号级目录，还是会话内已准备的包。 */
  iconSource: "account" | "session"
  installed: boolean | null
  /** 会话里已提交的选择；首页候选恒为 false。 */
  active: boolean
  status: string
  reason?: string | null
  config?: SessionPluginConfigSummary
  projected: boolean
}

/** 首页候选：只有账号级目录，没有会话状态。 */
export function catalogToConnectorItems(catalog: PluginCatalogEntry[]): PluginConnectorItem[] {
  return catalog.map((entry) => ({
    name: entry.name,
    display_name: entry.display_name,
    icon: entry.icon,
    iconSource: "account",
    installed: entry.installed,
    active: false,
    status: "not_prepared",
    projected: false,
  }))
}

/**
 * 会话列表叠加账号目录。
 *
 * 目录可用时展示字段以目录为准（包可能还没准备，会话列表拿不到名称和图标），
 * 目录不可用时退回会话行自己的字段，这样已选插件仍然可以取消。
 */
export function mergeConnectorItems(
  sessionPlugins: SessionPlugin[],
  catalog: PluginCatalogEntry[] | null,
): PluginConnectorItem[] {
  const byName = new Map((catalog ?? []).map((entry) => [entry.name, entry]))
  return sessionPlugins.map((plugin) => {
    const entry = byName.get(plugin.name)
    if (!entry) {
      return {
        name: plugin.name,
        display_name: plugin.display_name ?? null,
        icon: plugin.icon ?? null,
        iconSource: "session" as const,
        installed: plugin.installed,
        active: plugin.active,
        status: plugin.status,
        reason: plugin.reason,
        config: plugin.config,
        projected: plugin.projected,
      }
    }
    return {
      name: plugin.name,
      display_name: entry.display_name ?? plugin.display_name ?? null,
      icon: entry.icon,
      iconSource: "account" as const,
      installed: entry.installed,
      active: plugin.active,
      status: plugin.status,
      reason: plugin.reason,
      config: plugin.config,
      projected: plugin.projected,
    }
  })
}

/**
 * 一行的配置说明文案；权威状态来自配置接口。
 *
 * `unchecked` 刻意没有文案：列表没有读过用户的 Home，说任何话都是噪音，
 * 入口是开关本身。
 */
export function pluginConnectorSummary(state: string | undefined): string | null {
  if (state === "configured") return "配置已保存"
  if (state === "required") return "还需要填写配置"
  if (state === "error") return "配置声明有问题"
  return null
}

/** 按名称和显示名做本地过滤；空查询返回全部。 */
export function filterConnectorItems(
  items: PluginConnectorItem[],
  query: string,
): PluginConnectorItem[] {
  const needle = query.trim().toLowerCase()
  if (!needle) return items
  return items.filter((item) =>
    `${item.display_name ?? ""} ${item.name}`.toLowerCase().includes(needle),
  )
}
