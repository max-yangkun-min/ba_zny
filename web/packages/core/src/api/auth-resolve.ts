import { useAuthStore } from "../stores/auth-store"

/** 注入 REST / Socket 凭证；省略时回退到全局 `useAuthStore`。 */
export type ClientAuthConfig = {
  getAccessToken: () => string | null
  getSocketToken?: () => string | null
}

let clientAuthOverride: ClientAuthConfig | null = null

export function setClientAuthOverride(config: ClientAuthConfig | null) {
  clientAuthOverride = config
}

export function hasClientAuthOverride(): boolean {
  return clientAuthOverride !== null
}

export function resolveAccessToken(): string | null {
  if (clientAuthOverride) {
    return clientAuthOverride.getAccessToken()
  }
  return useAuthStore.getState().token
}

export function resolveSocketToken(): string | null {
  if (clientAuthOverride?.getSocketToken) {
    return clientAuthOverride.getSocketToken() ?? null
  }
  if (clientAuthOverride) {
    return clientAuthOverride.getAccessToken()
  }
  const { token, socketAuthToken } = useAuthStore.getState()
  return (token ?? socketAuthToken) ?? null
}
