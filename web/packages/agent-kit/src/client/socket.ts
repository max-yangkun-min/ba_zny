import { io, type Socket } from "socket.io-client"
import { buildSocketAuth, resolveAuthToken, type AuthOptions } from "./auth"
import type { ClientToServerEvents, ServerToClientEvents } from "./types/socket-events"

export type TypedSocket = Socket<ServerToClientEvents, ClientToServerEvents>

export interface CreateSocketOptions extends AuthOptions {
  baseUrl: string
  path?: string
  withCredentials?: boolean
}

export function createSocket(options: CreateSocketOptions): TypedSocket {
  const auth = buildSocketAuth(options)
  const token = resolveAuthToken(options)
  return io(options.baseUrl, {
    path: options.path ?? "/socket.io",
    withCredentials: options.withCredentials ?? true,
    query: typeof options.token === "function" || !token ? undefined : { token },
    auth: typeof options.token === "function" ? (cb) => cb(buildSocketAuth(options) ?? {}) : auth,
    autoConnect: false,
  })
}
