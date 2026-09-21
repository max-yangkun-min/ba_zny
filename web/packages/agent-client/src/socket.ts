import { io, type Socket } from "socket.io-client"
import { buildSocketAuth, resolveAuthToken, type AuthOptions } from "./auth"
import type { ClientToServerEvents, ServerToClientEvents } from "./types/socket-events"

export type TypedSocket = Socket<ServerToClientEvents, ClientToServerEvents>

export interface CreateSocketOptions extends AuthOptions {
  baseUrl: string
  /** MV3 service workers have WebSocket but no XMLHttpRequest. */
  transports?: ("polling" | "websocket")[]
  path?: string
}

export function createSocket(options: CreateSocketOptions): TypedSocket {
  const token = resolveAuthToken(options)
  return io(options.baseUrl, {
    path: options.path ?? "/socket.io",
    withCredentials: true,
    ...(options.transports ? { transports: options.transports } : {}),
    query: token ? { token } : undefined,
    auth:
      typeof options.token === "function"
        ? (cb) => cb(buildSocketAuth(options) ?? {})
        : (buildSocketAuth(options) ?? {}),
    autoConnect: false,
  })
}
