import type { AgentSocket } from "../sockets/event-bridge"
import { agentSocket, getSocket } from "../sockets/socket-state"

export { agentSocket, getSocket }
export type { AgentSocket }
export { getCaptureFrame } from "../sockets/event-bridge"
export { setOnWorkspaceFilesChanged } from "../runtime/session-effects"
