import type { AgentSocket } from "../sockets/event-bridge"
import { agentSocket, getSocket } from "../sockets/socket-state"

export { agentSocket, getSocket }
export type { AgentSocket }
export { setOnWorkspaceFilesChanged } from "../sockets/event-bridge"
