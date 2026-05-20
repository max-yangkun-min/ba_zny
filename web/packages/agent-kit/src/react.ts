import {
  AgentKitProvider as CoreAgentKitProvider,
  type AgentKitProviderProps as CoreAgentKitProviderProps,
  useBackgroundTasks,
  useChat,
  useSession,
  useSkills,
} from "@bladeai/agent-core"
import { createElement } from "react"
import { configureClient, type ClientAuthConfig } from "./client"

export type AgentKitProviderProps = Omit<CoreAgentKitProviderProps, "auth"> & {
  auth?: ClientAuthConfig
}

export function AgentKitProvider({ baseUrl, auth, children, ...props }: AgentKitProviderProps) {
  configureClient({ baseUrl, auth })

  return createElement(CoreAgentKitProvider, { baseUrl, auth, children, ...props })
}

export { useBackgroundTasks, useChat, useSession, useSkills }
export type { ClientAuthConfig }
