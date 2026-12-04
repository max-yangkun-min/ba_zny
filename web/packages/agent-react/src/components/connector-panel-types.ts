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

/** 触发器上最多直接显示几个插件头像，其余折成数量。 */
export const TRIGGER_ICON_LIMIT = 3

/** 触发器上的头像堆叠内容：前三个 + 折起来的数量。 */
export interface TriggerSummary {
  /** 前 TRIGGER_ICON_LIMIT 个选中项，**不管有没有图标 token**。 */
  visible: Array<Pick<PluginConnectorSelection, "name" | "displayName" | "icon" | "iconSource">>
  /** 超出 TRIGGER_ICON_LIMIT 的数量；0 表示不显示 `+N`。 */
  overflow: number
  /** 已选/已启用的总数，用于无障碍标签与提示。 */
  total: number
}

/**
 * 把一份插件列表折成触发器上的头像堆叠。
 *
 * 前三项都占位，**不管有没有图标 token**：没有图标的用显示名首字起头的圆形占位，
 * 「选了哪个」照样看得见。早先的实现把无图标的项从图标位里剔掉、还把它们算进
 * `overflow`，于是选中一个没有图标的插件时触发器毫无变化——选择在入口上不可见。
 */
export function triggerSummary(
  items: Array<Pick<PluginConnectorSelection, "name" | "displayName" | "icon" | "iconSource">>,
): TriggerSummary {
  const visible = items.slice(0, TRIGGER_ICON_LIMIT)
  return {
    visible,
    overflow: items.length - visible.length,
    total: items.length,
  }
}

export type ConnectorSections = Partial<Record<"plugins" | "computers" | "accounts", boolean>>
