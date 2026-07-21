import type { ReactNode } from "react"
import { useContext } from "react"
import type { BladeClient } from "@blade-hq/agent-client"
import { getBootstrappedClient } from "./bootstrap"
import { BladeContext } from "./context"

export interface BladeClientProviderProps {
  client?: BladeClient
  children: ReactNode
}

export function BladeClientProvider({ client, children }: BladeClientProviderProps) {
  const instance = client ?? getBootstrappedClient()
  return <BladeContext.Provider value={instance}>{children}</BladeContext.Provider>
}

export function useBladeClient(): BladeClient {
  return useContext(BladeContext) ?? getBootstrappedClient()
}
