import type { AgentSocket } from "./event-bridge"

export let agentSocket: AgentSocket | null = null

export function setAgentSocket(nextSocket: AgentSocket | null): void {
  agentSocket = nextSocket
}

export function getSocket(): AgentSocket {
  if (!agentSocket) throw new Error("Socket not initialized. Call bootstrapBladeClient() first.")
  return agentSocket
}
