import type { BladeClient } from "@blade-hq/agent-client"
import { createContext, useContext, type ReactNode } from "react"
import type { BladeHost } from "./host"

const BladeClientContext = createContext<BladeClient | null>(null)
const EMPTY_HOST: BladeHost = {}
const BladeHostContext = createContext<BladeHost>(EMPTY_HOST)

export interface BladeProviderProps {
  client: BladeClient
  /**
   * 宿主提供的业务动作（打开文件、跳转会话、上传附件……）。全部可选：
   * 没提供的动作，聊天界面里对应的按钮和菜单项不显示。传稳定引用（模块常量或
   * useMemo），每次渲染新建对象会让依赖它的清单反复重新加载。
   */
  host?: BladeHost
  children: ReactNode
}

/**
 * 提供 client 级共享（一条连接、一份鉴权）与宿主动作。不含任何全局状态：
 * 同一 Provider 下多个 ChatView / useAgentSession 各自独立。
 */
export function BladeProvider({ client, host, children }: BladeProviderProps) {
  return (
    <BladeClientContext.Provider value={client}>
      <BladeHostContext.Provider value={host ?? EMPTY_HOST}>{children}</BladeHostContext.Provider>
    </BladeClientContext.Provider>
  )
}

/** 读取当前 BladeProvider 提供的 client。不在 Provider 内使用时抛错。 */
export function useBladeClient(): BladeClient {
  const client = useContext(BladeClientContext)
  if (!client) {
    throw new Error("useBladeClient 必须在 <BladeProvider> 内使用")
  }
  return client
}

export function useOptionalBladeClient(): BladeClient | null {
  return useContext(BladeClientContext)
}

/** 读取宿主动作；不在 Provider 内或宿主没传 `host` 时是空对象（所有动作都缺失）。 */
export function useBladeHost(): BladeHost {
  return useContext(BladeHostContext)
}
