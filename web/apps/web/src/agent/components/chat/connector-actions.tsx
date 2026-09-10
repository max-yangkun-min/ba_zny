import { createContext, useContext, type ReactNode } from "react"

/**
 * 连接器面板需要宿主才能完成的动作。
 *
 * 面板本身在 `agent/` 里，同时被内置 Web 和浏览器扩展编译：扩展的别名只映射到
 * `src/agent/`，反向 import `@/components` 或 Web 路由会让它编译不过。所以跳转和
 * 「打开设置」这类必须由宿主决定的事情走这个上下文，SDK 不硬编码内部路径。
 *
 * 宿主没提供某项能力时，对应入口**不渲染**——留一个点了没反应的按钮比没有更糟。
 */
export interface ConnectorActions {
  /** 打开设置里的「设备与连接」。 */
  onConnectComputer?: () => void
  /** 添加 / 管理连接器：都去宿主自己的插件市场页。 */
  onOpenAppMarket?: () => void
}

const ConnectorActionsContext = createContext<ConnectorActions>({})

export function ConnectorActionsProvider({
  value,
  children,
}: {
  value: ConnectorActions
  children: ReactNode
}) {
  return <ConnectorActionsContext.Provider value={value}>{children}</ConnectorActionsContext.Provider>
}

/** 当前宿主支持哪些连接器动作；未提供时字段为 undefined。 */
export function useConnectorActions(): ConnectorActions {
  return useContext(ConnectorActionsContext)
}
