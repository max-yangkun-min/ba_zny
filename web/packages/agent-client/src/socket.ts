import { io, type Socket } from "socket.io-client"
import { buildSocketAuth, resolveAuthToken, type AuthOptions } from "./auth"
import type { ClientToServerEvents, ServerToClientEvents } from "./types/socket-events"
import { SDK_NAME, SDK_VERSION } from "./version"

export type TypedSocket = Socket<ServerToClientEvents, ClientToServerEvents>

export interface CreateSocketOptions extends AuthOptions {
  baseUrl: string
  path?: string
}

/** 握手时声明 SDK 身份，让 Server 能把旧 agent-kit 挡在门外并给出升级提示。 */
function withSdkIdentity(auth: { token: string } | undefined): Record<string, string> {
  return { ...(auth ?? {}), sdk: SDK_NAME, sdk_version: SDK_VERSION }
}

export function createSocket(options: CreateSocketOptions): TypedSocket {
  const token = resolveAuthToken(options)
  return io(options.baseUrl, {
    path: options.path ?? "/socket.io",
    withCredentials: true,
    query: token ? { token } : undefined,
    auth:
      typeof options.token === "function"
        ? (cb) => cb(withSdkIdentity(buildSocketAuth(options)))
        : withSdkIdentity(buildSocketAuth(options)),
    autoConnect: false,
  })
}
