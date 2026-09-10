import type { PluginConnectorItem } from "./plugin-connector"

/**
 * 首页选中的一个待选插件。
 *
 * 带上展示名和图标是为了两件事：后续的配置弹窗与失败提示能一直用业务名（只传技术
 * ID 的话，用户在面板里看到「示例登录」、在弹窗标题里看到 `demo-login`，等于要他认
 * 两遍），以及不用打开面板就能在触发器上看到自己选了什么。
 *
 * 技术 ID 仍是路径、授权、缓存与调用的权威。
 */
export interface PluginConnectorSelection {
  name: string
  displayName: string | null
  icon: string | null
  iconSource: PluginConnectorItem["iconSource"]
}

/** 面板一行 → 待选条目。 */
export function selectionFromItem(item: PluginConnectorItem): PluginConnectorSelection {
  return {
    name: item.name,
    displayName: item.display_name ?? null,
    icon: item.icon,
    iconSource: item.iconSource,
  }
}

/** 触发器上最多直接显示几个插件图标，其余折成数量。 */
export const TRIGGER_ICON_LIMIT = 3

/** 触发器要显示的内容：要么是若干图标加一个数量，要么是一个通用图标。 */
export interface TriggerSummary {
  icons: Array<Pick<PluginConnectorSelection, "name" | "icon" | "iconSource">>
  /** 超出 TRIGGER_ICON_LIMIT 的数量；0 表示不显示角标。 */
  overflow: number
  /** 已选/已启用的总数，用于无障碍标签与提示。 */
  total: number
}

/**
 * 把一份插件列表折成触发器上的显示内容。
 *
 * 图标 token 为空的项不占图标位——占位图标连成一排只会让人误以为自己选了三个
 * 不同的东西；它们仍计入数量。
 */
export function triggerSummary(
  items: Array<Pick<PluginConnectorSelection, "name" | "icon" | "iconSource">>,
): TriggerSummary {
  const withIcon = items.filter((item) => Boolean(item.icon))
  return {
    icons: withIcon.slice(0, TRIGGER_ICON_LIMIT),
    overflow: Math.max(0, items.length - Math.min(withIcon.length, TRIGGER_ICON_LIMIT)),
    total: items.length,
  }
}
