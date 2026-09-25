import type { ReactNode } from "react"
import { useContext } from "react"
import type { BladeClient } from "@blade-hq/agent-client"
import { getBootstrappedClient } from "./bootstrap"
import { ChatHostProvider } from "./chat-host/ChatHostProvider"
import { BladeContext } from "./context"

export interface BladeClientProviderProps {
  client?: BladeClient
  children: ReactNode
}

export function BladeClientProvider({ client, children }: BladeClientProviderProps) {
  const instance = client ?? getBootstrappedClient()
  return (
    <BladeContext.Provider value={instance}>
      {/* agent-react 聊天组件的客户端、宿主动作、会话来源与基础环境 */}
      <ChatHostProvider client={instance}>{children}</ChatHostProvider>
    </BladeContext.Provider>
  )
}

export function useBladeClient(): BladeClient {
  return useContext(BladeContext) ?? getBootstrappedClient()
}
