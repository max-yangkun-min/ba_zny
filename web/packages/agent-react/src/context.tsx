import type { BladeClient } from "@blade-hq/agent-client"
import { createContext, useContext, type ReactNode } from "react"

const BladeClientContext = createContext<BladeClient | null>(null)

export interface BladeProviderProps {
  client: BladeClient
  children: ReactNode
}

/**
 * 提供 client 级共享（一条连接、一份鉴权）。不含任何全局状态：
 * 同一 Provider 下多个 ChatView / useAgentSession 各自独立。
 */
export function BladeProvider({ client, children }: BladeProviderProps) {
  return <BladeClientContext.Provider value={client}>{children}</BladeClientContext.Provider>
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
